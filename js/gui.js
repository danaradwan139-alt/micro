/* DOM-only GUI controller; the simulation engines stay independent of the browser. */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  State
   * ------------------------------------------------------------------ */
  const parser = new AssemblyParser();
  let config = new Config();
  let engine = null;
  let parsedProgram = null;
  let memory = null;
  let cache = null;

  // history: one entry per simulated cycle { snapshot, cacheExtra }
  let history = [];
  let historyIndex = -1;
  let allLogs = [];            // cumulative event log [{cycle, message}]
  let playTimer = null;

  const MAX_HISTORY = 4000;
  const GUI_CYCLE_LIMIT = 20000;
  const STORE_OPS = ['SW', 'SD', 'S.D', 'S.S'];

  const ui = {
    mode: 'tomasulo',
    logFilter: 'all',
    memPage: 0,
    memChangedOnly: false,
    regActiveOnly: false
  };
  const MEM_PAGE_ROWS = 64;    // rows of 8 bytes per page

  const byId = (id) => document.getElementById(id);
  const qsa = (sel) => Array.from(document.querySelectorAll(sel));

  /* ------------------------------------------------------------------ *
   *  Sample programs
   * ------------------------------------------------------------------ */
  const SAMPLES = [
    {
      name: 'Example loop (from the project spec)',
      desc: 'Scales and updates an array in a loop. Shows renaming, a 2-bit predictor and a flush at loop exit.',
      program:
        'ADDI R1, R0, #0\nADDI R2, R0, #32\nLOOP:\nL.D F0, 0(R1)\nMUL.D F2, F0, F4\nADD.D F2, F2, F6\nS.D F2, 0(R1)\nADDI R1, R1, #8\nBNE R1, R2, LOOP',
      preload: 'R1 = 0\nF4 = 2.5\nF6 = 1.5'
    },
    {
      name: 'RAW / WAR / WAW hazards',
      desc: 'Classic hazard mix: F0 is a RAW, F6 a WAR and F10 a WAW. Register renaming removes the false dependences.',
      program:
        'L.D F0, 0(R1)\nMUL.D F4, F0, F2\nSUB.D F8, F6, F2\nDIV.D F10, F0, F6\nADD.D F6, F8, F2\nADD.D F10, F4, F6\nS.D F10, 8(R1)',
      preload: 'R1 = 0\nF2 = 2.0\nF6 = 3.0'
    },
    {
      name: 'Load / store address clash',
      desc: 'The second load reads the address the first store writes, so it must wait. The last load uses another block and may overlap.',
      program:
        'ADDI R1, R0, #0\nS.D F2, 0(R1)\nL.D F4, 0(R1)\nADD.D F6, F4, F2\nL.D F8, 16(R1)\nS.D F6, 8(R1)',
      preload: 'F2 = 4.5'
    },
    {
      name: 'Cache hits, misses and eviction',
      desc: 'Uses the default 4-line cache: second access hits the same block, later accesses evict the oldest block.',
      program:
        'L.D F0, 0(R0)\nL.D F2, 8(R0)\nL.D F4, 16(R0)\nL.D F6, 32(R0)\nL.D F8, 48(R0)\nL.D F10, 64(R0)\nL.D F12, 0(R0)\nADD.D F14, F0, F2',
      preload: ''
    },
    {
      name: 'Straight-line code (no loop)',
      desc: 'A short dependent FP chain with independent work that can complete out of order.',
      program:
        'L.D F0, 0(R0)\nL.D F2, 8(R0)\nMUL.D F4, F0, F2\nADD.D F6, F0, F2\nSUB.D F8, F4, F6\nDIV.D F10, F8, F2\nS.D F10, 24(R0)',
      preload: ''
    }
  ];

  /* ------------------------------------------------------------------ *
   *  Small utilities
   * ------------------------------------------------------------------ */
  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function fmt(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number' && !Number.isInteger(value) && Number.isFinite(value)) {
      return Number(value.toPrecision(8)).toString();
    }
    return String(value);
  }

  const dash = '<span class="dash">&ndash;</span>';
  const valHtml = (v) => (v === null || v === undefined ? dash : '<span class="num">' + esc(fmt(v)) + '</span>');

  function tagClass(tag) {
    if (/^Add/.test(tag)) return 'add';
    if (/^Mult/.test(tag)) return 'mul';
    if (/^Int/.test(tag)) return 'int';
    if (/^Load/.test(tag)) return 'load';
    if (/^Store/.test(tag)) return 'store';
    return '';
  }
  const tagHtml = (tag) => (tag ? '<span class="tag ' + tagClass(tag) + '">' + esc(tag) + '</span>' : dash);
  const badge = (text, kind, title) =>
    '<span class="badge b-' + kind + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>';

  function opOf(text) {
    return String(text || '').trim().split(/\s+/)[0].toUpperCase();
  }

  function labelMap() {
    const out = {};
    const labels = parsedProgram && parsedProgram.labels;
    if (!labels || typeof labels !== 'object') return out;
    if (labels instanceof Map) labels.forEach((pc, name) => { out[pc] = name; });
    else Object.keys(labels).forEach((name) => { if (typeof labels[name] === 'number') out[labels[name]] = name; });
    return out;
  }

  /* ------------------------------------------------------------------ *
   *  Toasts, status
   * ------------------------------------------------------------------ */
  function toast(message, kind, sticky) {
    const node = document.createElement('div');
    node.className = 'toast ' + kind;
    node.innerHTML = '<span class="toast-msg">' + esc(message) + '</span><button type="button" class="toast-x" aria-label="Dismiss">&times;</button>';
    const remove = () => { if (node.parentNode) node.parentNode.removeChild(node); };
    node.querySelector('.toast-x').addEventListener('click', remove);
    byId('toastArea').appendChild(node);
    if (!sticky) window.setTimeout(remove, 3200);
    return node;
  }

  function clearError() {
    qsa('.toast.error').forEach((n) => n.parentNode && n.parentNode.removeChild(n));
  }

  function showError(error) {
    clearError();
    toast(error && error.message ? error.message : String(error), 'error', true);
    setStatus('error', 'Error');
  }

  function setStatus(kind, text) {
    const pill = byId('statusPill');
    pill.className = 'status-pill ' + kind;
    pill.textContent = text;
  }

  function updateStatus() {
    if (!engine) return setStatus('idle', 'Not assembled');
    if (engine.finished) return setStatus('finished', 'Finished · ' + engine.cycle + ' cycles');
    if (playTimer) return setStatus('running', 'Running');
    if (!engine.cycle) return setStatus('ready', 'Ready');
    return setStatus('paused', 'Paused');
  }

  /* ------------------------------------------------------------------ *
   *  Configuration + preloads (same engine contract as before)
   * ------------------------------------------------------------------ */
  function readConfig() {
    const next = new Config();
    next.latencies['ADD.D'] = Number(byId('latAdd').value);
    next.latencies['SUB.D'] = Number(byId('latSub').value);
    next.latencies['MUL.D'] = Number(byId('latMul').value);
    next.latencies['DIV.D'] = Number(byId('latDiv').value);
    next.latencies.ADDI = Number(byId('latAddi').value);
    next.latencies.SUBI = Number(byId('latSubi').value);
    next.latencies.BRANCH = Number(byId('latBranch').value);
    next.latencies.LOAD = Number(byId('latLoad').value);
    next.latencies.STORE = Number(byId('latStore').value);
    next.rsSizes.fpAdd = Number(byId('fpAddSize').value);
    next.rsSizes.fpMul = Number(byId('fpMulSize').value);
    next.rsSizes.int = Number(byId('intSize').value);
    next.rsSizes.load = Number(byId('loadSize').value);
    next.rsSizes.store = Number(byId('storeSize').value);
    next.rsSizes.queue = Number(byId('queueSize').value);
    next.cacheSize = Number(byId('cacheSize').value);
    next.blockSize = Number(byId('blockSize').value);
    next.hitLatency = Number(byId('hitLatency').value);
    next.missPenalty = Number(byId('missPenalty').value);
    next.memorySize = Number(byId('memorySize').value);
    next.seed = byId('seedInput').value.trim() === '' ? null : Number(byId('seedInput').value);
    next.mode = ui.mode;
    next.validate();
    return next;
  }

  function parsePreloads() {
    const result = { registers: {}, memory: {} };
    byId('preloadText').value.split('\n').forEach((line) => {
      line = line.replace(/\/\/.*$/, '').replace(/;.*$/, '').trim();
      if (!line) return;
      const memoryMatch = /^MEM\s*\[\s*(\d+)\s*\]\s*=\s*(.+)$/i.exec(line);
      if (memoryMatch) {
        const address = Number(memoryMatch[1]);
        const valueText = memoryMatch[2].trim();
        const value = Number(valueText);
        if (!Number.isFinite(value)) throw new Error('Invalid memory pre-load value "' + valueText + '".');
        result.memory[address] = { value: value, kind: valueText.indexOf('.') !== -1 ? 'double' : 'int64' };
        return;
      }
      const registerMatch = /^([RF])(\d+)\s*=\s*(.+)$/i.exec(line);
      if (!registerMatch) throw new Error('Invalid preload line "' + line + '".');
      const name = registerMatch[1].toUpperCase() + Number(registerMatch[2]);
      const value = Number(registerMatch[3].trim());
      if (!Number.isFinite(value)) throw new Error('Invalid register value on line "' + line + '".');
      result.registers[name] = value;
    });
    return result;
  }

  function applyPreloads(preloads) {
    Object.keys(preloads.registers).forEach((name) => {
      const match = /^([RF])(\d+)$/i.exec(name);
      const kind = match[1];
      const index = Number(match[2]);
      if (kind === 'R') {
        if (index !== 0) engine.registerR[index] = preloads.registers[name];
      } else {
        engine.registerF[index] = preloads.registers[name];
      }
      if (engine.finalRegisterR) {
        if (kind === 'R') engine.finalRegisterR[index] = index === 0 ? 0 : preloads.registers[name];
        else engine.finalRegisterF[index] = preloads.registers[name];
      }
    });
    Object.keys(preloads.memory).forEach((addressText) => {
      const address = Number(addressText);
      const item = preloads.memory[addressText];
      if (item.kind === 'double') memory.writeDouble(address, item.value);
      else memory.writeInt64(address, BigInt(Math.trunc(item.value)));
    });
  }

  /* ------------------------------------------------------------------ *
   *  Assemble, history, restore
   * ------------------------------------------------------------------ */
  function assemble(silent) {
    try {
      clearError();
      stopPlay();
      config = readConfig();
      parsedProgram = parser.parse(byId('programText').value);
      parser.validateOperands(parsedProgram.instructions);
      const preloads = parsePreloads();
      memory = new Memory(config.memorySize);
      memory.seedRandom(config.seed);
      cache = new Cache(memory, config);
      if (config.mode === 'pipeline') {
        engine = new Pipeline(parsedProgram.instructions, config, memory, cache);
      } else {
        engine = new Tomasulo(parsedProgram.instructions, config, memory, cache);
      }
      applyPreloads(preloads);
      if (engine.buildSchedule) {
        // buildSchedule() already ran inside the constructor; reset its per-PC visit counter so the
        // loop-iteration tags start at 0 instead of continuing from the first (discarded) schedule.
        engine.pcVisits = {};
        engine.buildSchedule();
      }
      history = [];
      historyIndex = -1;
      allLogs = [];
      ui.memPage = 0;
      pushHistory();
      render();
      if (!silent) toast('Assembled ' + parsedProgram.instructions.length + ' instructions · ' +
        (ui.mode === 'pipeline' ? 'regular pipeline' : 'Tomasulo') + ' mode', 'ok');
    } catch (error) {
      showError(error);
    }
  }

  function captureEntry() {
    const c = engine.cache;
    return {
      snapshot: engine.snapshot(),
      cacheExtra: {
        hits: c.hits,
        misses: c.misses,
        clock: c.clock,
        lruCounter: c.lruCounter,
        fills: Array.from(c.fills.entries()).map((pair) => [pair[0], Object.assign({}, pair[1])]),
        lastAccess: c.lastAccess ? Object.assign({}, c.lastAccess) : null
      }
    };
  }

  function pushHistory() {
    history = history.slice(0, historyIndex + 1);
    history.push(captureEntry());
    if (history.length > MAX_HISTORY) history.shift();
    historyIndex = history.length - 1;
  }

  /* Rebuild the live engine from a stored history entry so that Back + Step stays correct. */
  function restoreEntry(entry) {
    const snapshot = entry.snapshot;
    const extra = entry.cacheExtra;
    engine.cycle = snapshot.cycle || 0;
    engine.logs = (snapshot.logs || []).map((event) => Object.assign({}, event));
    engine.registerR = (snapshot.registerR || engine.registerR).slice();
    engine.registerF = (snapshot.registerF || engine.registerF).slice();
    if (snapshot.qiR) engine.qiR = snapshot.qiR.slice();
    if (snapshot.qiF) engine.qiF = snapshot.qiF.slice();
    if (snapshot.predictorBits !== undefined) engine.predictorBits = snapshot.predictorBits;
    engine.branchMispredictions = snapshot.branchMispredictions || 0;
    engine.flushes = snapshot.flushes || 0;
    engine.dynamic = JSON.parse(JSON.stringify(snapshot.dynamic || []));
    engine.queue = JSON.parse(JSON.stringify(snapshot.queue || []));
    if (snapshot.pcVisits) engine.pcVisits = Object.assign({}, snapshot.pcVisits);
    if (snapshot.nextUid !== undefined) engine.nextUid = snapshot.nextUid;
    if (snapshot.nextFetchOrder !== undefined) engine.nextFetchOrder = snapshot.nextFetchOrder;
    engine.memory.bytes.set(snapshot.memory);

    engine.cache.reset();
    (snapshot.cache || []).forEach((row) => {
      const line = engine.cache.lines[row.line];
      if (!line) return;
      line.valid = row.valid;
      line.dirty = row.dirty;
      line.tag = row.tag;
      line.lru = row.lru;
      line.data.set(row.bytes);
    });
    if (extra) {
      engine.cache.hits = extra.hits;
      engine.cache.misses = extra.misses;
      engine.cache.clock = extra.clock;
      engine.cache.lruCounter = extra.lruCounter;
      engine.cache.fills = new Map(extra.fills.map((pair) => [pair[0], Object.assign({}, pair[1])]));
      engine.cache.lastAccess = extra.lastAccess ? Object.assign({}, extra.lastAccess) : null;
    }

    if (snapshot.pc !== undefined) engine.pc = snapshot.pc;
    if (snapshot.stations) {
      ['fpAdd', 'fpMul', 'intStations', 'loadBuffers', 'storeBuffers'].forEach((key) => {
        const source = snapshot.stations[key];
        if (source) engine[key].forEach((station, index) => Object.assign(station, source[index]));
      });
    }
    engine.finished = engine.isTerminated ? engine.isTerminated() : snapshot.cycle >= (engine.totalCycles || 0);
  }

  function trimLogsTo(cycle) {
    allLogs = allLogs.filter((event) => event.cycle <= cycle);
  }

  /* The Tomasulo engine records execStart on the station for loads/stores (address-calculation start)
     but not on the instruction record, so copy it over for the timing table. */
  function fillMissingExecStarts() {
    if (!engine.dynamic || !engine.loadBuffers || !engine.storeBuffers) return;
    engine.loadBuffers.concat(engine.storeBuffers).forEach((station) => {
      if (!station.busy || station.execStart === null || station.execStart === undefined) return;
      const record = engine.dynamic.find((r) => r.uid === station.uid);
      if (record && (record.execStart === null || record.execStart === undefined)) record.execStart = station.execStart;
    });
  }

  /* Advance the engine one cycle and record logs + history. Returns false if already finished. */
  function advanceOne() {
    if (engine.finished) return false;
    trimLogsTo(engine.cycle);
    engine.step();
    fillMissingExecStarts();
    (engine.logs || []).forEach((event) => {
      allLogs.push({ cycle: event.cycle !== undefined ? event.cycle : engine.cycle, message: event.message });
    });
    pushHistory();
    return true;
  }

  /* ------------------------------------------------------------------ *
   *  Controls
   * ------------------------------------------------------------------ */
  function step() {
    if (!engine) { showError(new Error('Assemble the program before stepping.')); return; }
    try {
      clearError();
      if (!advanceOne()) {
        stopPlay();
        toast('The simulation has already finished (' + engine.cycle + ' cycles).', 'info');
      }
      render();
    } catch (error) {
      stopPlay();
      showError(error);
      render();
      setStatus('error', 'Error');
    }
  }

  function back() {
    if (!engine) return;
    stopPlay();
    if (historyIndex > 0) {
      historyIndex--;
      restoreEntry(history[historyIndex]);
      trimLogsTo(engine.cycle);
      clearError();
      render();
    }
  }

  function runNCycles() {
    if (!engine) return assemble();
    stopPlay();
    const count = Math.max(1, Number(byId('runNInput').value) || 1);
    try {
      clearError();
      for (let i = 0; i < count; i++) if (!advanceOne()) break;
    } catch (error) {
      showError(error);
    }
    render();
    if (engine.finished) setStatus('finished', 'Finished · ' + engine.cycle + ' cycles');
  }

  function runToEnd() {
    if (!engine) return assemble();
    stopPlay();
    try {
      clearError();
      let guard = 0;
      while (!engine.finished && guard++ < GUI_CYCLE_LIMIT) advanceOne();
      if (!engine.finished) {
        toast('Stopped after ' + GUI_CYCLE_LIMIT + ' cycles. The program may contain an endless loop.', 'error', true);
      }
    } catch (error) {
      showError(error);
    }
    render();
    if (engine.finished) setStatus('finished', 'Finished · ' + engine.cycle + ' cycles');
  }

  function stopPlay() {
    if (playTimer) window.clearInterval(playTimer);
    playTimer = null;
    byId('playLabel').textContent = 'Play';
    byId('playIcon').innerHTML = '<use href="#i-play"/>';
  }

  function startPlay() {
    byId('playLabel').textContent = 'Pause';
    byId('playIcon').innerHTML = '<use href="#i-pause"/>';
    const perSecond = Number(byId('speedSlider').value);
    playTimer = window.setInterval(() => {
      if (!engine || engine.finished) { stopPlay(); render(); return; }
      step();
      if (engine.finished) { stopPlay(); updateStatus(); }
    }, 1000 / perSecond);
    updateStatus();
  }

  function togglePlay() {
    if (!engine) {
      assemble(true);
      if (!engine) return;
    }
    if (playTimer) { stopPlay(); updateStatus(); return; }
    if (engine.finished) { toast('The simulation has already finished. Press Assemble / Reset to run again.', 'info'); return; }
    startPlay();
  }

  /* ------------------------------------------------------------------ *
   *  Rendering helpers
   * ------------------------------------------------------------------ */
  const CLOSE_TO_BOTTOM = 40;
  function setHtmlKeepScroll(node, html) {
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < CLOSE_TO_BOTTOM;
    node.innerHTML = html;
    if (atBottom) node.scrollTop = node.scrollHeight;
  }

  function isComplete(record) {
    if (record.flushed) return false;
    if (record.write !== null && record.write !== undefined) return true;
    const op = opOf(record.text);
    return (op === 'BEQ' || op === 'BNE') && /resolved/.test(record.note || '');
  }

  function computeStats(entry) {
    const snap = entry.snapshot;
    const dyn = snap.dynamic || [];
    const cycle = snap.cycle || 0;
    let issued, completed, flushedCount = 0;
    if (ui.mode === 'pipeline') {
      issued = dyn.filter((r) => r.IF <= cycle).length;
      completed = dyn.filter((r) => r.WB <= cycle).length;
    } else {
      issued = dyn.filter((r) => !r.flushed && r.issue !== null && r.issue !== undefined).length;
      completed = dyn.filter(isComplete).length;
      flushedCount = dyn.filter((r) => r.flushed).length;
    }
    const hits = entry.cacheExtra.hits;
    const misses = entry.cacheExtra.misses;
    const accesses = hits + misses;
    return {
      cycle: cycle,
      issued: issued,
      completed: completed,
      flushedCount: flushedCount,
      total: dyn.length,
      ipc: cycle > 0 ? completed / cycle : 0,
      hits: hits,
      misses: misses,
      hitRate: accesses > 0 ? hits / accesses : null,
      mispredictions: snap.branchMispredictions || 0,
      flushes: snap.flushes || 0
    };
  }

  /* ------------------------------------------------------------------ *
   *  Render: summary, listing, CDB, predictor, queue
   * ------------------------------------------------------------------ */
  function renderSummary(entry) {
    const s = computeStats(entry);
    const snap = entry.snapshot;
    const cards = [];
    cards.push(['s-info', 'Completed', s.completed + '<small> / ' + (ui.mode === 'pipeline' ? s.total : s.issued) + '</small>',
      ui.mode === 'pipeline' ? 'instructions through WB' : 'completed / issued']);
    cards.push(['s-ok', 'IPC', s.ipc.toFixed(3), 'instructions per cycle']);
    cards.push(['s-teal', 'Cache hit rate', s.hitRate === null ? '&ndash;' : Math.round(s.hitRate * 100) + '%',
      s.hits + ' hits · ' + s.misses + ' misses']);
    cards.push(['s-warn', 'Mispredictions', String(s.mispredictions), s.flushes + ' flushes']);
    if (ui.mode === 'tomasulo' && snap.stations) {
      let busy = 0;
      let total = 0;
      ['fpAdd', 'fpMul', 'intStations', 'loadBuffers', 'storeBuffers'].forEach((k) => {
        (snap.stations[k] || []).forEach((st) => { total++; if (st.busy) busy++; });
      });
      cards.push(['s-purple', 'Stations busy', busy + '<small> / ' + total + '</small>', 'reservation stations + buffers']);
      cards.push(['s-bad', 'Flushed instr.', String(s.flushedCount), 'discarded wrong-path work']);
    } else {
      cards.push(['s-purple', 'Total cycles', String(engine.totalCycles || 0), 'for the whole program']);
    }
    byId('summaryStrip').innerHTML = cards.map((c) =>
      '<div class="stat ' + c[0] + '"><div class="lbl">' + c[1] + '</div><div class="val">' + c[2] +
      '</div><div class="sub2">' + c[3] + '</div></div>').join('');
  }

  function renderProgramListing(snap) {
    if (!parsedProgram) { byId('programListing').innerHTML = ''; return; }
    const labels = labelMap();
    const dyn = snap.dynamic || [];
    const cycle = snap.cycle || 0;
    const inflight = {};
    let pointer = null;
    if (ui.mode === 'pipeline') {
      dyn.forEach((r) => {
        if (r.IF <= cycle && r.WB >= cycle) inflight[r.pc] = (inflight[r.pc] || 0) + 1;
        if (r.IF === cycle) pointer = r.pc;
      });
    } else {
      dyn.forEach((r) => {
        if (!r.flushed && !isComplete(r)) inflight[r.pc] = (inflight[r.pc] || 0) + 1;
      });
      pointer = snap.pc;
    }
    byId('programListing').innerHTML = parsedProgram.instructions.map((ins) => {
      const at = pointer === ins.pc;
      const n = inflight[ins.pc] || 0;
      return '<div class="lrow' + (at ? ' at-pc' : '') + (n ? ' inflight' : '') + '">' +
        '<span class="ptr">' + (at ? '&#9654;' : '') + '</span>' +
        '<span class="pcn">' + ins.pc + '</span>' +
        '<span>' + (labels[ins.pc] ? '<span class="tag int" style="margin-right:6px">' + esc(labels[ins.pc]) + ':</span>' : '') + esc(ins.text) + '</span>' +
        (n ? '<span class="flight" title="instances currently in flight">' + n + '</span>' : '<span></span>') +
        '</div>';
    }).join('');
  }

  function renderCdb(snap) {
    const node = byId('cdbCard');
    const cycle = snap.cycle || 0;
    const dyn = snap.dynamic || [];
    let html = '';
    (snap.logs || []).filter((l) => /CDB conflict/.test(l.message)).forEach((l) => {
      html += '<div class="cdb-warn">&#9888; ' + esc(l.message) + ' <span style="font-weight:400">(oldest instruction wins)</span></div>';
    });
    const writers = dyn.filter((r) => r.write === cycle && !r.flushed);
    writers.forEach((r) => {
      const op = opOf(r.text);
      if (STORE_OPS.indexOf(op) !== -1) {
        html += '<div class="cdb-item store"><span class="arrow">&#9654;</span><span>Memory write &nbsp;<code>' + esc(r.text) + '</code></span></div>';
      } else {
        const destMatch = /^\S+\s+([RF]\d+)/i.exec(r.text);
        html += '<div class="cdb-item"><span class="arrow">&#9664;</span><span>Broadcast ' +
          (destMatch ? '<b>' + esc(destMatch[1].toUpperCase()) + '</b> ' : '') + 'from <code>' + esc(r.text) + '</code></span></div>';
      }
    });
    if (!html) html = '<div class="cdb-idle">' + (cycle === 0 ? 'Waiting for the first cycle.' : 'Bus idle this cycle.') + '</div>';
    node.innerHTML = html;
  }

  function renderPredictor(snap, prevSnap) {
    const bits = snap.predictorBits === undefined ? engine.predictorBits : snap.predictorBits;
    if (bits === undefined) { byId('predictorState').innerHTML = '<div class="cdb-idle">No predictor data.</div>'; return; }
    const names = ['Strongly NT', 'Weakly NT', 'Weakly T', 'Strongly T'];
    let html = '<div class="pred-states">';
    for (let i = 0; i < 4; i++) {
      html += '<div class="pred-state ' + (i >= 2 ? 't' : 'nt') + (i === bits ? ' active' : '') + '"><b>' +
        i.toString(2).padStart(2, '0') + '</b><small>' + names[i] + '</small></div>';
      if (i < 3) html += '<span class="pred-arrow">&rsaquo;</span>';
    }
    html += '</div><div class="pred-line">' +
      (bits >= 2 ? badge('Predicts TAKEN', 'ok') : badge('Predicts NOT TAKEN', 'bad'));
    if (prevSnap && prevSnap.predictorBits !== undefined && prevSnap.predictorBits !== bits) {
      html += badge('updated ' + prevSnap.predictorBits.toString(2).padStart(2, '0') + ' \u2192 ' + bits.toString(2).padStart(2, '0'), 'info');
    }
    const branchLog = (snap.logs || []).filter((l) => /^Branch /.test(l.message)).pop();
    if (branchLog) html += '<span class="last">' + esc(branchLog.message) + '</span>';
    html += '</div>';
    byId('predictorState').innerHTML = html;
  }

  function renderQueue(snap) {
    const items = (snap.stations && snap.stations.queue) || [];
    const capacity = config.rsSizes.queue;
    byId('queueCount').textContent = items.length + ' / ' + capacity;
    byId('queueTable').innerHTML = items.length
      ? '<div class="queue-list">' + items.map((text, i) =>
        '<div class="q-item"><span class="qn">' + (i + 1) + '</span>' + esc(text) + '</div>').join('') + '</div>'
      : '<div class="cdb-idle">Queue empty.</div>';
  }

  /* ------------------------------------------------------------------ *
   *  Render: timing table (Tomasulo table / pipeline grid)
   * ------------------------------------------------------------------ */
  function noteHtml(note) {
    if (!note) return '';
    return String(note).split(/[;,]\s*/).filter(Boolean).map((part) => {
      if (/^HIT$/i.test(part)) return badge('HIT', 'ok', 'Cache hit');
      if (/^MISS$/i.test(part)) return badge('MISS', 'bad', 'Cache miss');
      if (/mispredict/i.test(part)) return badge('mispredict', 'bad', 'Branch was mispredicted');
      if (/flushed/i.test(part)) return badge('flushed', 'muted', 'Discarded after a misprediction');
      return '<span class="note">' + esc(part) + '</span>';
    }).join(' ');
  }

  function tomasuloStatus(r) {
    if (r.flushed) return ['Flushed', 'muted', 'Discarded after a branch misprediction'];
    const op = opOf(r.text);
    const isStore = STORE_OPS.indexOf(op) !== -1;
    const isBranch = op === 'BEQ' || op === 'BNE';
    if (isBranch && /resolved/.test(r.note || '')) return ['Resolved', 'info', 'Branch outcome known'];
    if (r.write !== null && r.write !== undefined) return isStore ? ['Stored', 'ok', 'Memory write finished'] : ['Written', 'ok', 'Result broadcast on the CDB'];
    if (r.execEnd !== null && r.execEnd !== undefined) {
      return isBranch ? ['Await resolve', 'purple', 'Waiting for older branches to resolve'] : ['Wait CDB', 'purple', 'Finished executing, waiting for the common data bus'];
    }
    if (r.execStart !== null && r.execStart !== undefined) return ['Executing', 'ok', 'In a functional unit / accessing memory'];
    return ['Issued', 'warn', 'In a station, waiting for operands or a unit'];
  }

  function renderTimingTomasulo(snap) {
    const cycle = snap.cycle || 0;
    const dyn = snap.dynamic || [];
    byId('timingTitle').textContent = 'Instruction timing (Tomasulo)';
    byId('timingLegend').innerHTML =
      badge('Issued', 'warn') + badge('Executing', 'ok') + badge('Wait CDB', 'purple') + badge('Written', 'ok') + badge('Flushed', 'muted');
    if (!dyn.length) {
      byId('timingTable').innerHTML = '<div class="empty">No instruction has been issued yet. Press <b>Step</b> to begin.</div>';
      return;
    }
    const cell = (v) => (v === null || v === undefined ? dash : '<span class="num">' + v + '</span>');
    let html = '<table><thead><tr><th>#</th><th class="left">Instruction</th><th>Issue</th><th title="For loads/stores: start of the address calculation">Exec start</th><th title="For loads/stores: end of the memory access">Exec end</th><th>Write</th><th>Status</th><th class="left">Notes</th></tr></thead><tbody>';
    dyn.forEach((r, i) => {
      const st = tomasuloStatus(r);
      const now = (v) => (v === cycle && v !== null ? ' class="now"' : '');
      html += '<tr class="' + (r.flushed ? 'row-flushed' : '') + '">' +
        '<td class="dash">' + (i + 1) + '</td>' +
        '<td class="insn">' + esc(r.text) + '<span class="iter" title="Loop iteration">it ' + esc(r.iteration) + '</span></td>' +
        '<td' + now(r.issue) + '>' + cell(r.issue) + '</td>' +
        '<td' + now(r.execStart) + '>' + cell(r.execStart) + '</td>' +
        '<td' + now(r.execEnd) + '>' + cell(r.execEnd) + '</td>' +
        '<td' + now(r.write) + '>' + cell(r.write) + '</td>' +
        '<td>' + badge(st[0], st[1], st[2]) + '</td>' +
        '<td class="left">' + noteHtml(r.note) + '</td></tr>';
    });
    html += '</tbody></table>';
    setHtmlKeepScroll(byId('timingTable'), html);
  }

  function renderTimingPipeline(snap) {
    const cycle = snap.cycle || 0;
    const dyn = snap.dynamic || [];
    byId('timingTitle').textContent = 'Pipeline timing diagram';
    byId('timingLegend').innerHTML =
      ['IF', 'ID', 'EX', 'MEM', 'WB'].map((s) => '<span class="chip ' + s + '">' + s + '</span>').join('') +
      '<span class="chip S">S = stall</span>';
    const total = Math.max(engine.totalCycles || 0, cycle, 1);
    const rows = dyn.filter((r) => r.IF <= cycle);
    if (!rows.length) {
      byId('timingTable').innerHTML = '<div class="empty">The pipeline is empty. Press <b>Step</b> to fetch the first instruction.</div>';
      return;
    }
    let html = '<table class="pgrid"><thead><tr><th class="sticky-col">Instruction</th>';
    for (let c = 1; c <= total; c++) html += '<th class="' + (c === cycle ? 'cur' : '') + '">' + c + '</th>';
    html += '</tr></thead><tbody>';
    rows.forEach((r) => {
      html += '<tr><td class="sticky-col insn">' + esc(r.text) + '<span class="iter">it ' + esc(r.iteration) + '</span> ' + noteHtml(r.note) + '</td>';
      for (let c = 1; c <= total; c++) {
        let stage = '';
        if (r.IF === c) stage = 'IF';
        else if (r.ID === c) stage = 'ID';
        else if (r.EX.indexOf(c) !== -1) stage = 'EX';
        else if (r.MEM.indexOf(c) !== -1) stage = 'MEM';
        else if (r.WB === c) stage = 'WB';
        else if (r.stallCycles && r.stallCycles.indexOf(c) !== -1) stage = 'S';
        if (c > cycle) html += '<td class="future"></td>';
        else if (!stage) html += '<td' + (c === cycle ? ' class="cur-col"' : '') + '></td>';
        else html += '<td class="stage ' + stage + (c === cycle ? ' cur-col' : '') + '">' + stage + '</td>';
      }
      html += '</tr>';
    });
    html += '</tbody></table>';
    const container = byId('timingTable');
    container.innerHTML = html;
    const cur = container.querySelector('th.cur');
    if (cur) {
      const left = cur.offsetLeft - container.clientWidth / 2;
      if (cur.offsetLeft > container.scrollLeft + container.clientWidth - 60 || cur.offsetLeft < container.scrollLeft + 240) {
        container.scrollLeft = Math.max(0, left);
      }
    }
    container.scrollTop = container.scrollHeight;
  }

  function renderTiming(snap) {
    if (ui.mode === 'pipeline') renderTimingPipeline(snap);
    else renderTimingTomasulo(snap);
  }

  /* ------------------------------------------------------------------ *
   *  Render: stations
   * ------------------------------------------------------------------ */
  const STATE_INFO = {
    FREE: ['Free', 'muted', 'Not in use'],
    WAIT: ['Waiting', 'warn', 'Waiting for operands from the CDB'],
    READY: ['Ready', 'info', 'Operands ready, waiting to start executing'],
    EXEC: ['Executing', 'ok', 'Executing in a functional unit'],
    ADDRESS: ['Addr pending', 'info', 'Base register ready, address calculation not started'],
    ADDRESS_EXEC: ['Calc addr', 'ok', 'Calculating the effective address'],
    MEM_READY: ['Mem wait', 'warn', 'Address known, waiting for ordering checks / memory port'],
    MEM: ['Memory', 'ok', 'Accessing the data cache'],
    DONE: ['Wait CDB', 'purple', 'Finished, waiting for the common data bus'],
    DONE_WRITE: ['Wrote', 'ok', 'Result broadcast']
  };
  const GROUPS = [
    { key: 'fpAdd', title: 'FP Add / Sub', cls: 'add', kind: 'alu' },
    { key: 'fpMul', title: 'FP Mul / Div', cls: 'mul', kind: 'alu' },
    { key: 'intStations', title: 'Integer & Branch', cls: 'int', kind: 'alu' },
    { key: 'loadBuffers', title: 'Load buffers', cls: 'load', kind: 'load' },
    { key: 'storeBuffers', title: 'Store buffers', cls: 'store', kind: 'store' }
  ];

  function stateBadge(station) {
    const info = STATE_INFO[station.state] || [station.state || '', 'muted', ''];
    let html = badge(info[0], info[1], info[2]);
    if (station.busy && station.note) html += ' ' + noteHtml(station.note);
    return html;
  }

  function renderStations(snap) {
    if (ui.mode !== 'tomasulo' || !snap.stations) { byId('stationsTables').innerHTML = ''; return; }
    const dynByUid = new Map((snap.dynamic || []).map((r) => [r.uid, r]));
    let html = '';
    GROUPS.forEach((g) => {
      const rows = snap.stations[g.key] || [];
      const busyCount = rows.filter((r) => r.busy).length;
      let head;
      if (g.kind === 'alu') head = ['Name', 'Op', 'Vj', 'Vk', 'Qj', 'Qk', 'Time', 'State'];
      else if (g.kind === 'load') head = ['Name', 'Op', 'Address', 'Base (Qj)', 'Time', 'State'];
      else head = ['Name', 'Op', 'Address', 'Base (Qj)', 'Data (Vk)', 'Data (Qk)', 'Time', 'State'];
      let body = '';
      rows.forEach((st) => {
        const rec = st.busy ? dynByUid.get(st.uid) : null;
        const title = rec ? ' title="' + esc(rec.text) + '"' : '';
        const time = st.busy && st.remaining ? '<span class="remain">' + st.remaining + '</span>' : dash;
        const common = '<td class="left">' + tagHtml(st.name) + '</td>' +
          '<td' + title + '>' + (st.busy ? '<b>' + esc(st.op || '') + '</b>' : dash) + '</td>';
        let mid;
        if (g.kind === 'alu') {
          mid = '<td>' + (st.busy ? valHtml(st.Vj) : dash) + '</td><td>' + (st.busy ? valHtml(st.Vk) : dash) + '</td>' +
            '<td>' + (st.busy ? tagHtml(st.Qj) : dash) + '</td><td>' + (st.busy ? tagHtml(st.Qk) : dash) + '</td>';
        } else if (g.kind === 'load') {
          mid = '<td>' + (st.busy ? valHtml(st.address) : dash) + '</td><td>' + (st.busy ? tagHtml(st.Qj) : dash) + '</td>';
        } else {
          mid = '<td>' + (st.busy ? valHtml(st.address) : dash) + '</td><td>' + (st.busy ? tagHtml(st.Qj) : dash) + '</td>' +
            '<td>' + (st.busy ? valHtml(st.Vk) : dash) + '</td><td>' + (st.busy ? tagHtml(st.Qk) : dash) + '</td>';
        }
        body += '<tr class="' + (st.busy ? 'busy' : 'free') + '">' + common + mid + '<td>' + time + '</td><td>' + stateBadge(st) + '</td></tr>';
      });
      html += '<section class="st-card g-' + g.cls + '"><div class="st-head"><h3>' + g.title + '</h3><span class="count">' +
        busyCount + ' / ' + rows.length + ' busy</span></div><div class="table-scroll"><table><thead><tr>' +
        head.map((h, i) => '<th' + (i === 0 ? ' class="left"' : '') + '>' + h + '</th>').join('') +
        '</tr></thead><tbody>' + body + '</tbody></table></div></section>';
    });
    byId('stationsTables').innerHTML = html;
  }

  /* ------------------------------------------------------------------ *
   *  Render: registers
   * ------------------------------------------------------------------ */
  function regGrid(values, prevValues, qi, prefix, hideZero) {
    let html = '';
    values.forEach((value, i) => {
      const changed = prevValues && prevValues[i] !== value && !(Number.isNaN(value) && Number.isNaN(prevValues[i]));
      const pendingTag = qi ? qi[i] : null;
      const zero = value === 0 || value === 0n;
      if (hideZero && zero && !pendingTag && !changed) return;
      html += '<div class="reg' + (pendingTag ? ' pending' : '') + (changed ? ' changed' : '') + (zero ? ' zero' : '') + '">' +
        '<span class="rn">' + prefix + i + '</span>' +
        (pendingTag ? '<span class="rq">' + tagHtml(pendingTag) + '</span>' : '') +
        '<span class="rv">' + esc(fmt(value)) + '</span></div>';
    });
    return html || '<div class="empty">All registers are zero.</div>';
  }

  function renderRegisters(snap, prevSnap) {
    byId('integerRegisters').innerHTML = regGrid(snap.registerR, prevSnap && prevSnap.registerR, snap.qiR, 'R', ui.regActiveOnly);
    byId('floatingRegisters').innerHTML = regGrid(snap.registerF, prevSnap && prevSnap.registerF, snap.qiF, 'F', ui.regActiveOnly);
  }

  /* ------------------------------------------------------------------ *
   *  Render: cache and memory
   * ------------------------------------------------------------------ */
  function hexCells(bytes) {
    return '<span class="hexrow">' + Array.from(bytes).map((b, i) =>
      '<i' + ((i + 1) % 8 === 0 ? ' class="g"' : '') + '>' + b.toString(16).padStart(2, '0') + '</i>').join('') + '</span>';
  }

  function renderCache(entry, prevEntry) {
    const snap = entry.snapshot;
    const lines = snap.cache || [];
    const prevLines = prevEntry ? prevEntry.snapshot.cache || [] : null;
    const x = entry.cacheExtra;
    const total = x.hits + x.misses;
    const rate = total ? Math.round((x.hits / total) * 100) : 0;
    byId('cacheGeometry').textContent = lines.length + ' lines × ' + config.blockSize + ' B · fully associative · LRU · write-back / write-allocate';
    byId('cacheCounters').innerHTML =
      '<span class="cc hit">Hits<b>' + x.hits + '</b></span><span class="cc miss">Misses<b>' + x.misses + '</b></span>' +
      '<span class="cc">Hit rate<b>' + (total ? rate + '%' : '–') + '</b></span>' +
      '<div class="hitbar" title="Hit rate"><i style="width:' + (total ? rate : 0) + '%"></i></div>';

    let html = '<table><thead><tr><th>Line</th><th>Valid</th><th>Dirty</th><th>Block #</th><th>Base addr</th><th>LRU</th><th class="left">Data bytes (hex)</th></tr></thead><tbody>';
    lines.forEach((line, i) => {
      const p = prevLines ? prevLines[i] : null;
      const touched = p && (p.lru !== line.lru || p.tag !== line.tag || p.valid !== line.valid || p.dirty !== line.dirty);
      html += '<tr class="' + (line.valid ? '' : 'line-invalid') + (line.dirty ? ' line-dirty' : '') + (touched ? ' line-now' : '') + '">' +
        '<td><b>' + line.line + '</b></td>' +
        '<td>' + (line.valid ? badge('V', 'ok') : badge('–', 'muted')) + '</td>' +
        '<td>' + (line.dirty ? badge('D', 'warn', 'Dirty: newer than memory (write-back)') : dash) + '</td>' +
        '<td class="num">' + (line.valid ? line.tag : '–') + '</td>' +
        '<td class="num">' + (line.baseAddress === null ? '–' : line.baseAddress) + '</td>' +
        '<td class="num">' + line.lru + '</td>' +
        '<td class="left">' + hexCells(line.bytes) + '</td></tr>';
    });
    html += '</tbody></table>';
    byId('cacheTable').innerHTML = html;
  }

  function overlayMemory(snap) {
    const mem = Uint8Array.from(snap.memory);
    (snap.cache || []).forEach((l) => {
      if (l.valid && l.dirty && l.baseAddress !== null) mem.set(l.bytes, l.baseAddress);
    });
    return mem;
  }

  function renderMemory(snap, prevSnap) {
    const mem = overlayMemory(snap);
    const prevMem = prevSnap ? overlayMemory(prevSnap) : null;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const dirtyLines = (snap.cache || []).filter((l) => l.valid && l.dirty && l.baseAddress !== null);
    const totalRows = Math.floor(mem.length / 8);
    const pages = Math.max(1, Math.ceil(totalRows / MEM_PAGE_ROWS));
    ui.memPage = Math.min(Math.max(0, ui.memPage), pages - 1);

    const rowChanged = (row) => {
      if (!prevMem) return false;
      for (let k = row * 8; k < row * 8 + 8; k++) if (mem[k] !== prevMem[k]) return true;
      return false;
    };

    let rowIds = [];
    if (ui.memChangedOnly) {
      for (let r = 0; r < totalRows && rowIds.length < 256; r++) if (rowChanged(r)) rowIds.push(r);
      byId('memPageLabel').textContent = rowIds.length + ' changed row' + (rowIds.length === 1 ? '' : 's');
    } else {
      const start = ui.memPage * MEM_PAGE_ROWS;
      for (let r = start; r < Math.min(start + MEM_PAGE_ROWS, totalRows); r++) rowIds.push(r);
      byId('memPageLabel').textContent = 'Addresses ' + (start * 8) + ' – ' + (Math.min(start + MEM_PAGE_ROWS, totalRows) * 8 - 1) +
        '  (page ' + (ui.memPage + 1) + '/' + pages + ')';
    }
    byId('memPrev').disabled = ui.memChangedOnly || ui.memPage <= 0;
    byId('memNext').disabled = ui.memChangedOnly || ui.memPage >= pages - 1;

    let html = '<table><thead><tr><th>Address</th><th class="left">Bytes (hex)</th><th>Double</th><th>Int64</th><th class="left">Flags</th></tr></thead><tbody>';
    if (!rowIds.length) html += '<tr><td colspan="5" class="empty">No memory rows changed in this cycle.</td></tr>';
    rowIds.forEach((r) => {
      const address = r * 8;
      const dirty = dirtyLines.some((l) => address >= l.baseAddress && address < l.baseAddress + config.blockSize);
      const changed = rowChanged(r);
      html += '<tr class="' + (changed ? 'mem-changed' : dirty ? 'mem-dirty' : '') + '">' +
        '<td class="num">' + address + '</td>' +
        '<td class="left">' + hexCells(mem.subarray(address, address + 8)) + '</td>' +
        '<td class="num">' + esc(fmt(view.getFloat64(address, true))) + '</td>' +
        '<td class="num">' + esc(view.getBigInt64(address, true).toString()) + '</td>' +
        '<td class="left">' + (changed ? badge('changed', 'warn') + ' ' : '') + (dirty ? badge('dirty in cache', 'warn', 'Newest value is in a dirty cache line') : '') + '</td></tr>';
    });
    html += '</tbody></table>';
    byId('memoryTable').innerHTML = html;
  }

  /* ------------------------------------------------------------------ *
   *  Render: log + statistics
   * ------------------------------------------------------------------ */
  function logCategory(message) {
    if (/CDB/.test(message)) return 'cdb';
    if (/^Cache (HIT|MISS)/.test(message)) return 'cache';
    if (/Address-clash|Wrong-path/.test(message)) return 'memory';
    if (/^Branch|Mispredict|Flush/i.test(message)) return 'branch';
    if (/Issue stall/.test(message)) return 'issue';
    return 'other';
  }

  function renderLog(snap) {
    const cycle = snap.cycle || 0;
    const groups = new Map();
    allLogs.forEach((event) => {
      if (event.cycle > cycle) return;
      const category = logCategory(event.message);
      if (ui.logFilter !== 'all' && category !== ui.logFilter) return;
      if (!groups.has(event.cycle)) groups.set(event.cycle, []);
      groups.get(event.cycle).push({ message: event.message, category: category });
    });
    const cycles = Array.from(groups.keys()).sort((a, b) => a - b).slice(-300);
    let html = '';
    cycles.forEach((c) => {
      html += '<div class="log-cycle' + (c === cycle ? ' current' : '') + '"><div class="ch">Cycle ' + c + '</div><div>' +
        groups.get(c).map((item) => {
          let extra = '';
          if (/MISS/.test(item.message)) extra = ' miss';
          else if (/HIT/.test(item.message)) extra = ' hit';
          if (/Mispredict|Flush/.test(item.message)) extra += ' flush';
          return '<div class="log-item cat-' + item.category + extra + '"><span class="dot"></span><span class="msg">' + esc(item.message) + '</span></div>';
        }).join('') + '</div></div>';
    });
    const node = byId('eventLog');
    node.innerHTML = html || '<div class="empty">' + (cycle === 0 ? 'Events will appear here as the simulation runs.' : 'No events match this filter yet.') + '</div>';
    node.scrollTop = node.scrollHeight;
  }

  function renderStatistics(entry) {
    const s = computeStats(entry);
    const cards = [
      [s.cycle, 'Cycles elapsed'],
      [s.completed, 'Instructions completed'],
      [s.ipc.toFixed(3), 'IPC'],
      [s.hits, 'Cache hits'],
      [s.misses, 'Cache misses'],
      [s.hitRate === null ? '–' : (s.hitRate * 100).toFixed(1) + '%', 'Hit rate'],
      [s.mispredictions, 'Branch mispredictions'],
      [s.flushes, 'Pipeline flushes']
    ];
    if (ui.mode === 'tomasulo') cards.push([s.flushedCount, 'Instructions flushed']);
    else cards.push([engine.totalCycles || 0, 'Total scheduled cycles']);
    byId('statistics').innerHTML = cards.map((c) =>
      '<div class="stat-card"><strong>' + esc(c[0]) + '</strong><span>' + c[1] + '</span></div>').join('');
  }

  function renderProgress(entry) {
    const bar = byId('progressBar');
    if (!engine) { bar.style.width = '0'; return; }
    let pct = 0;
    if (engine.finished) pct = 100;
    else if (ui.mode === 'pipeline' && engine.totalCycles) pct = Math.min(100, (engine.cycle / engine.totalCycles) * 100);
    bar.style.width = pct + '%';
  }

  /* ------------------------------------------------------------------ *
   *  Render: top level
   * ------------------------------------------------------------------ */
  function renderEmpty() {
    byId('cycleCounter').textContent = '0';
    byId('summaryStrip').innerHTML = '';
    byId('timingTable').innerHTML = '<div class="empty">Load or write a program, then press <b>Assemble / Reset</b>.</div>';
    updateStatus();
  }

  function render() {
    document.body.setAttribute('data-mode', ui.mode);
    if (!engine || historyIndex < 0) { renderEmpty(); return; }
    const entry = history[historyIndex];
    const prevEntry = historyIndex > 0 ? history[historyIndex - 1] : null;
    const snap = entry.snapshot;
    const prevSnap = prevEntry ? prevEntry.snapshot : null;

    byId('cycleCounter').textContent = snap.cycle || 0;
    renderSummary(entry);
    renderProgramListing(snap);
    renderCdb(snap);
    renderPredictor(snap, prevSnap);
    renderQueue(snap);
    renderTiming(snap);
    renderStations(snap);
    renderRegisters(snap, prevSnap);
    renderCache(entry, prevEntry);
    renderMemory(snap, prevSnap);
    renderLog(snap);
    renderStatistics(entry);
    renderProgress(entry);
    byId('backButton').disabled = historyIndex <= 0;
    updateStatus();
  }

  /* ------------------------------------------------------------------ *
   *  UI wiring
   * ------------------------------------------------------------------ */
  function updateGutter() {
    const lines = byId('programText').value.split('\n').length;
    let text = '';
    for (let i = 1; i <= lines; i++) text += i + '\n';
    byId('gutter').textContent = text.trimEnd();
  }

  function loadSample(index) {
    const sample = SAMPLES[index];
    if (!sample) return;
    byId('programText').value = sample.program;
    byId('preloadText').value = sample.preload;
    byId('sampleDesc').textContent = sample.desc;
    updateGutter();
    assemble(true);
    if (engine) toast('Loaded sample: ' + sample.name, 'ok');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { window.localStorage.setItem('sim-theme', theme); } catch (e) { /* storage may be blocked */ }
  }

  function setMode(mode) {
    ui.mode = mode;
    qsa('#modeSwitch .seg').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    document.body.setAttribute('data-mode', mode);
    if (engine) assemble(true);
    else render();
    if (engine) toast('Switched to ' + (mode === 'pipeline' ? 'regular pipeline' : 'Tomasulo') + ' mode', 'info');
  }

  function setSidebar(show) {
    document.body.classList.toggle('sidebar-hidden', !show);
    byId('sidebarLabel').textContent = show ? 'Hide setup' : 'Show setup';
    byId('sidebarToggle').setAttribute('aria-pressed', show ? 'true' : 'false');
    try { window.localStorage.setItem('sim-sidebar', show ? 'shown' : 'hidden'); } catch (e) { /* ignore */ }
  }

  function bindControls() {
    byId('sidebarToggle').addEventListener('click', () => {
      setSidebar(document.body.classList.contains('sidebar-hidden'));
    });

    byId('fileInput').addEventListener('change', (event) => {
      const file = event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        byId('programText').value = reader.result;
        byId('sampleDesc').textContent = 'Loaded from ' + file.name;
        updateGutter();
        clearError();
        assemble(true);
        if (engine) toast('Loaded ' + file.name, 'ok');
      };
      reader.onerror = () => showError(new Error('Could not read the selected file.'));
      reader.readAsText(file);
      event.target.value = '';
    });

    byId('assembleButton').addEventListener('click', () => assemble(false));
    byId('stepButton').addEventListener('click', step);
    byId('backButton').addEventListener('click', back);
    byId('runNButton').addEventListener('click', runNCycles);
    byId('playButton').addEventListener('click', togglePlay);
    byId('runEndButton').addEventListener('click', runToEnd);

    byId('speedSlider').addEventListener('input', () => {
      byId('speedLabel').textContent = byId('speedSlider').value + '/s';
      if (playTimer) { stopPlay(); startPlay(); }
    });

    qsa('#modeSwitch .seg').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.mode !== ui.mode) setMode(b.dataset.mode);
    }));

    byId('themeButton').addEventListener('click', () => {
      applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });

    qsa('#setupTabs .seg').forEach((b) => b.addEventListener('click', () => {
      qsa('#setupTabs .seg').forEach((x) => x.classList.toggle('active', x === b));
      qsa('.setup-pane').forEach((p) => p.classList.toggle('active', p.id === b.dataset.setup));
    }));

    qsa('.tab').forEach((button) => button.addEventListener('click', () => {
      qsa('.tab').forEach((t) => t.classList.toggle('active', t === button));
      qsa('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === button.dataset.tab));
    }));

    qsa('#logFilters .filter').forEach((button) => button.addEventListener('click', () => {
      ui.logFilter = button.dataset.filter;
      qsa('#logFilters .filter').forEach((f) => f.classList.toggle('active', f === button));
      if (engine) renderLog(history[historyIndex].snapshot);
    }));

    byId('regActiveOnly').addEventListener('change', (e) => { ui.regActiveOnly = e.target.checked; render(); });
    byId('memChanged').addEventListener('change', (e) => { ui.memChangedOnly = e.target.checked; render(); });
    byId('memPrev').addEventListener('click', () => { ui.memPage--; render(); });
    byId('memNext').addEventListener('click', () => { ui.memPage++; render(); });
    const jump = () => {
      const address = Number(byId('memJump').value);
      if (!Number.isFinite(address) || address < 0) return;
      ui.memChangedOnly = false;
      byId('memChanged').checked = false;
      ui.memPage = Math.floor(address / 8 / MEM_PAGE_ROWS);
      render();
    };
    byId('memJumpBtn').addEventListener('click', jump);
    byId('memJump').addEventListener('keydown', (e) => { if (e.key === 'Enter') jump(); });

    const editor = byId('programText');
    editor.addEventListener('input', updateGutter);
    editor.addEventListener('scroll', () => { byId('gutter').scrollTop = editor.scrollTop; });

    const select = byId('sampleSelect');
    select.innerHTML = '<option value="">Load a sample program…</option>' +
      SAMPLES.map((s, i) => '<option value="' + i + '">' + esc(s.name) + '</option>').join('');
    select.addEventListener('change', () => {
      if (select.value !== '') loadSample(Number(select.value));
    });

    document.addEventListener('keydown', (event) => {
      const tag = (event.target && event.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); assemble(false); return; }
      if (typing) return;
      if (event.key === 'ArrowRight') { event.preventDefault(); step(); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); back(); }
      else if (event.key === ' ' && tag !== 'BUTTON') { event.preventDefault(); togglePlay(); }
    });
  }

  /* ------------------------------------------------------------------ *
   *  Start-up
   * ------------------------------------------------------------------ */
  (function init() {
    let theme = null;
    try { theme = window.localStorage.getItem('sim-theme'); } catch (e) { /* ignore */ }
    if (!theme) theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);

    bindControls();
    let sidebarPref = null;
    try { sidebarPref = window.localStorage.getItem('sim-sidebar'); } catch (e) { /* ignore */ }
    // On screens too narrow to show the setup panel next to the full Tomasulo dashboard, start with it hidden.
    setSidebar(sidebarPref ? sidebarPref === 'shown' : window.innerWidth >= 1800);
    byId('programText').value = SAMPLES[0].program;
    byId('preloadText').value = SAMPLES[0].preload;
    byId('sampleDesc').textContent = SAMPLES[0].desc;
    updateGutter();
    assemble(true);
  }());
}());