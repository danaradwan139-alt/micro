/*
 * In-order 5-stage MIPS pipeline (IF, ID, EX, MEM, WB) following the model used in
 * CSEN 702 - Practice Assignment 2.
 *
 *   Exercise 1B  no forwarding, a register can be written and read in the same cycle
 *                (WB first half / ID second half), branches stall the fetch until they
 *                resolve at the end of EX ............................ preset 'ex1b'
 *   Exercise 1C  full forwarding, predict NOT taken, branch resolved in ID ... 'ex1c'
 *   Exercise 1D  full forwarding, predict taken, branch resolved in ID ....... 'ex1d'
 *   Exercise 2   multi-cycle FP units (MUL.D = M1..M7, ADD.D = A1..A4), in-order issue,
 *                pipelined execution and in-order writeback; WB-port (structural) and
 *                WAW hazards are detected and reported exactly as in the solution ... 'ex2'
 *
 * Timing rules (they reproduce every table of the assignment):
 *   IF(i)  = max(IF(i-1)+1, ID(i-1), redirect)    IF is busy until i-1 enters ID
 *   ID(i)  = max(IF(i)+1, EX(i-1), operand rule)  ID is busy until i-1 enters EX
 *   EX(i)  = max(ID(i)+1, operand rule)           integer EX is 1 cycle, FP EX = latency
 *   MEM    = EX end + 1 (FP results pass MEM without using the memory port)
 *   WB     = MEM end + 1
 *   No forwarding : a source is read in ID, so ID >= WB(producer).
 *   Forwarding    : EX >= ready+1 (ready = end of EX for ALU/FP, end of MEM for loads);
 *                   store data is needed in MEM, so EX >= ready;
 *                   a branch resolved in ID needs ID >= ready+1.
 */
class Pipeline {
  constructor(instructions, config, memory, cache, options) {
    this.instructions = instructions || [];
    this.config = config || new Config();
    this.memory = memory || new Memory(this.config.memorySize);
    this.cache = cache || new Cache(this.memory, this.config);
    this.parser = new AssemblyParser();
    this.options = Pipeline.mergeOptions(this.config.pipeline, options);
    this.preloaded = {};
    this.reset();
  }

  /* ------------------------------------------------------------------ options */

  static mergeOptions(...layers) {
    const out = Object.assign({}, Pipeline.DEFAULTS);
    out.fpLatencies = {};
    out.fpPipelined = Object.assign({}, Pipeline.DEFAULTS.fpPipelined);
    layers.forEach((layer) => {
      if (!layer) return;
      Object.keys(layer).forEach((key) => {
        if (key === 'fpLatencies' || key === 'fpPipelined') out[key] = Object.assign({}, out[key], layer[key]);
        else out[key] = layer[key];
      });
    });
    return out;
  }

  /* Change the pipeline model, e.g. pipeline.setOptions({ forwarding: false }). */
  setOptions(options) {
    this.options = Pipeline.mergeOptions(this.options, options);
    this.reset();
    return this;
  }

  /* Switch to one of the assignment's set-ups: 'ex1b', 'ex1c', 'ex1d', 'ex2'. */
  usePreset(name) {
    const preset = Pipeline.PRESETS[name];
    if (!preset) throw new Error('Unknown preset "' + name + '". Use one of: ' + Object.keys(Pipeline.PRESETS).join(', ') + '.');
    return this.setOptions(preset);
  }

  validateOptions() {
    const o = this.options;
    const policies = ['stall', 'predict-not-taken', 'predict-taken', 'dynamic'];
    if (policies.indexOf(o.branchPolicy) === -1) throw new Error('branchPolicy must be one of: ' + policies.join(', ') + '.');
    if (['ID', 'EX'].indexOf(o.branchResolveStage) === -1) throw new Error('branchResolveStage must be "ID" or "EX".');
    if (['detect', 'stall'].indexOf(o.wbConflict) === -1) throw new Error('wbConflict must be "detect" or "stall".');
  }

  fpLatency(op) {
    const fromOptions = this.options.fpLatencies[op];
    if (fromOptions) return fromOptions;
    const fromConfig = this.config.latencies && this.config.latencies[op];
    if (fromConfig) return fromConfig;
    return Pipeline.FP_DEFAULT_LATENCY[op];
  }

  /* ------------------------------------------------------------------ state */

  reset() {
    this.config.validate();
    this.validateOptions();
    this.cycle = 0;
    this.finished = false;
    this.error = null;
    this.logs = [];
    this.history = [];
    this.dynamic = [];
    this.hazards = [];
    this.registerR = new Array(32).fill(0);
    this.registerF = new Array(32).fill(0);
    this.applyRegisterValues(this.preloaded);
    this.workMemory = this.memory.snapshot();
    this.buildSchedule();
  }

  /* e.g. preloadRegisters({ R2: 0, R3: 396 }) for Exercise 1 (R3 = R2 + 396). */
  preloadRegisters(regs) {
    Object.keys(regs || {}).forEach((name) => this.reg(name));
    this.preloaded = Object.assign({}, this.preloaded, regs);
    this.reset();
  }

  applyRegisterValues(regs) {
    Object.keys(regs || {}).forEach((name) => {
      const r = this.reg(name);
      if (r.kind === 'R') this.registerR[r.index] = regs[name];
      else this.registerF[r.index] = regs[name];
    });
    this.registerR[0] = 0;
  }

  log(message) {
    this.logs.push({ cycle: this.cycle, message: message });
  }

  /* ------------------------------------------------------------------ operands */

  reg(arg, expectedKind) {
    const match = /^\s*([RF])(\d+)\s*$/i.exec(String(arg));
    if (!match) throw new Error('Invalid register name "' + arg + '".');
    const kind = match[1].toUpperCase();
    const index = parseInt(match[2], 10);
    if (index < 0 || index > 31) throw new Error('Register index out of range: "' + arg + '".');
    if (expectedKind && kind !== expectedKind) {
      throw new Error('Expected an ' + expectedKind + ' register but found "' + arg + '".');
    }
    return { kind: kind, index: index };
  }

  address(arg) {
    const match = /^\s*(-?\d+)?\s*\(\s*([RF]\d+)\s*\)\s*$/i.exec(String(arg));
    if (!match) throw new Error('Invalid memory operand "' + arg + '" (expected offset(Rn)).');
    return { offset: match[1] ? parseInt(match[1], 10) : 0, base: this.reg(match[2], 'R') };
  }

  immediate(arg) {
    const value = Number(String(arg).trim().replace(/^#/, ''));
    if (!Number.isFinite(value)) throw new Error('Invalid immediate "' + arg + '".');
    return value;
  }

  decode(ins) {
    const op = String(ins.op).toUpperCase();
    const info = Pipeline.OPCODES[op];
    if (!info) throw new Error('Unsupported instruction "' + ins.op + '" on line ' + ins.line + '.');
    const a = ins.args || [];
    const use = (r, when) => ({ kind: r.kind, index: r.index, when: when });
    const d = { op: op, info: info, cls: info.cls, srcs: [], dest: null };

    switch (info.cls) {
      case 'alu':
        d.dest = this.reg(a[0], 'R');
        d.srcs = [use(this.reg(a[1], 'R'), 'EX'), use(this.reg(a[2], 'R'), 'EX')];
        break;
      case 'alui':
        d.dest = this.reg(a[0], 'R');
        d.srcs = [use(this.reg(a[1], 'R'), 'EX')];
        d.imm = this.immediate(a[2]);
        break;
      case 'load': {
        d.dest = this.reg(a[0], info.kind);
        const mem = this.address(a[1]);
        d.base = mem.base;
        d.offset = mem.offset;
        d.srcs = [use(mem.base, 'EX')];
        break;
      }
      case 'store': {
        // Accepts both "SD R1, 0(R2)" and "SD 0(R2), R1" (both forms appear in the assignment).
        const memArg = a.findIndex((x) => /\(/.test(String(x)));
        if (memArg === -1) throw new Error('Missing memory operand on line ' + ins.line + '.');
        const mem = this.address(a[memArg]);
        d.base = mem.base;
        d.offset = mem.offset;
        d.data = this.reg(a[memArg === 0 ? 1 : 0], info.kind);
        d.srcs = [use(mem.base, 'EX'), use(d.data, 'MEM')];
        break;
      }
      case 'branch':
        d.srcs = [use(this.reg(a[0], 'R'), 'BR'), use(this.reg(a[1], 'R'), 'BR')];
        d.label = a[2];
        break;
      case 'branchz':
        d.srcs = [use(this.reg(a[0], 'R'), 'BR')];
        d.label = a[1];
        break;
      case 'fp':
        d.dest = this.reg(a[0], 'F');
        d.srcs = [use(this.reg(a[1], 'F'), 'EX'), use(this.reg(a[2], 'F'), 'EX')];
        break;
      default:
        break; // NOP / "..."
    }
    return d;
  }

  resolveTarget(ins, label) {
    if (typeof ins.target === 'number') return ins.target;
    const name = String(label === undefined ? '' : label).trim();
    if (/^-?\d+$/.test(name)) return parseInt(name, 10);
    const wanted = name.toLowerCase();
    for (let i = 0; i < this.instructions.length; i++) {
      const candidate = this.instructions[i];
      const labels = [].concat(candidate.label || [], candidate.labels || []).map((x) => String(x).toLowerCase());
      if (labels.indexOf(wanted) !== -1) return i;
      const inline = /^\s*([A-Za-z_]\w*)\s*:/.exec(candidate.text || '');
      if (inline && inline[1].toLowerCase() === wanted) return i;
    }
    throw new Error('Unknown branch label "' + name + '" on line ' + ins.line + '.');
  }

  currentRegisterValue(kind, index) {
    if (kind === 'R') return index === 0 ? 0 : this.finalRegisterR[index];
    return this.finalRegisterF[index];
  }

  decodeBytes(bytes, op) {
    if (!bytes) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (op === 'LW') return view.getUint32(0, true);
    if (op === 'LD') return Number(view.getBigInt64(0, true));
    if (op === 'L.S') return view.getFloat32(0, true);
    return view.getFloat64(0, true);
  }

  encodeBytes(value, op, size) {
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    if (op === 'S.S') view.setFloat32(0, value, true);
    else if (op === 'SW') view.setUint32(0, value >>> 0, true);
    else if (op === 'S.D') view.setFloat64(0, value, true);
    else view.setBigInt64(0, BigInt(Math.trunc(value)), true);
    return bytes;
  }

  /* ------------------------------------------------------------------ scheduling */

  buildSchedule() {
    const opt = this.options;
    const forwarding = !!opt.forwarding;
    const resolveInID = opt.branchResolveStage === 'ID';

    this.cache.reset();
    this.workMemory = this.memory.snapshot();
    let timingCache = null;
    if (!opt.idealMemory) {
      const timingMemory = new Memory(this.memory.size);
      timingMemory.bytes.set(this.workMemory);
      timingCache = new Cache(timingMemory, this.config);
    }
    this.dynamic = [];
    this.hazards = [];
    this.pcVisits = {};
    this.predictorBits = 3;
    let schedulePredictorBits = 3;
    this.branchMispredictions = 0;
    this.flushes = 0;
    this.error = null;
    this.finalRegisterR = this.registerR.slice();
    this.finalRegisterF = this.registerF.slice();

    const readyAt = { R: new Array(32).fill(0), F: new Array(32).fill(0) };
    const wbAt = { R: new Array(32).fill(0), F: new Array(32).fill(0) };
    const lastWriter = { R: new Array(32).fill(null), F: new Array(32).fill(null) };
    const wbPortUsed = new Set();
    const unitFreeAt = {};
    const memoryOperations = [];
    let previousWbCycle = 0;
    let prevIF = 0;
    let prevID = 0;
    let prevEX = 0;
    let fetchAt = 0;
    let pc = 0;
    let uid = 1;
    let guard = 0;

    for (; guard < 10000; guard++) {
      if (pc < 0 || pc >= this.instructions.length) break;
      const ins = this.instructions[pc];
      const d = this.decode(ins);
      const cls = d.cls;
      const iteration = this.pcVisits[pc] || 0;
      this.pcVisits[pc] = iteration + 1;

      // ---- data hazards (RAW)
      let idMin = 0;
      let exMin = 0;
      d.srcs.forEach((s) => {
        if (s.kind === 'R' && s.index === 0) return;
        if (!forwarding) {
          idMin = Math.max(idMin, wbAt[s.kind][s.index]);
          return;
        }
        const ready = readyAt[s.kind][s.index];
        if (s.when === 'BR' && resolveInID) idMin = Math.max(idMin, ready + 1);
        else if (s.when === 'MEM') exMin = Math.max(exMin, ready);
        else exMin = Math.max(exMin, ready + 1);
      });

      // ---- IF / ID / EX
      const ifCycle = Math.max(prevIF + 1, prevID, fetchAt);
      const idCycle = Math.max(ifCycle + 1, prevEX, idMin);
      let exStart = Math.max(idCycle + 1, exMin);
      let exLength = 1;
      let exLabels = ['EX'];
      if (cls === 'fp') {
        const unit = d.info.unit;
        exLength = this.fpLatency(d.op);
        if (!opt.fpPipelined[unit]) exStart = Math.max(exStart, unitFreeAt[unit] || 0);
        exLabels = [];
        for (let k = 1; k <= exLength; k++) exLabels.push(Pipeline.FP_STAGE_PREFIX[unit] + k);
      }
      const exCycles = [];
      for (let c = exStart; c < exStart + exLength; c++) exCycles.push(c);
      const exEnd = exStart + exLength - 1;
      if (cls === 'fp' && !opt.fpPipelined[d.info.unit]) unitFreeAt[d.info.unit] = exEnd + 1;

      // ---- functional execution (program order)
      let address = null;
      let size = null;
      let loadValue = null;
      let storeValue = null;
      let storeBytes = null;
      if (cls === 'load' || cls === 'store') {
        address = this.currentRegisterValue('R', d.base.index) + d.offset;
        size = d.info.size;
        try {
          this.memory.checkAlignment(address, size);
          if (cls === 'load') {
            loadValue = this.decodeBytes(this.workMemory.subarray(address, address + size), d.op);
          } else {
            storeValue = this.currentRegisterValue(d.data.kind, d.data.index);
            storeBytes = this.encodeBytes(storeValue, d.op, size);
            this.workMemory.set(storeBytes, address);
          }
        } catch (error) {
          throw new Error('Pipeline memory access on line ' + ins.line + ': ' + error.message);
        }
      }

      let writeValue = null;
      if (d.dest) {
        if (cls === 'load') writeValue = loadValue;
        else if (cls === 'alu') {
          writeValue = d.info.fn(this.currentRegisterValue('R', d.srcs[0].index), this.currentRegisterValue('R', d.srcs[1].index));
        } else if (cls === 'alui') {
          writeValue = d.info.fn(this.currentRegisterValue('R', d.srcs[0].index), d.imm);
        } else if (cls === 'fp') {
          writeValue = d.info.fn(this.currentRegisterValue('F', d.srcs[0].index), this.currentRegisterValue('F', d.srcs[1].index));
        }
      }

      // ---- MEM (FP results bypass the memory port, like Exercise 2 cycle 10)
      let memStart = exEnd + 1;
      const isMemoryOperation = cls === 'load' || cls === 'store';
      if (isMemoryOperation) {
        memoryOperations.forEach((older) => {
          const sameAddress = older.address === address;
          const conflicts = cls === 'store' || older.kind === 'store';
          if (sameAddress && conflicts && older.end >= memStart) {
            memStart = Math.max(memStart, older.end + 1);
          }
        });
      }

      let memLength = 1;
      if (isMemoryOperation && timingCache) {
        while (timingCache.clock < memStart - 1) timingCache.advanceCycle();
        const cacheResult = cls === 'load'
          ? timingCache.read(address, size)
          : timingCache.write(address, storeBytes);
        if (cacheResult && cacheResult.latency > 1) memLength = cacheResult.latency;
      }
      const memEnd = memStart + memLength - 1;
      const memCycles = [];
      for (let c = memStart; c <= memEnd; c++) memCycles.push(c);
      if (isMemoryOperation) memoryOperations.push({ address: address, kind: cls, end: memEnd });

      // ---- WB
      let wbCycle = Math.max(memEnd + 1, previousWbCycle);
      const writesRegister = d.dest && !(d.dest.kind === 'R' && d.dest.index === 0);
      let wawWith = null;
      if (writesRegister) {
        const previous = lastWriter[d.dest.kind][d.dest.index];
        if (opt.wbConflict === 'stall') {
          if (previous) wbCycle = Math.max(wbCycle, previous.WB + 1);
          while (wbPortUsed.has(wbCycle)) wbCycle++;
        } else if (previous && wbCycle <= previous.WB) {
          wawWith = previous;
        }
        wbPortUsed.add(wbCycle);
        readyAt[d.dest.kind][d.dest.index] = cls === 'load' ? memEnd : exEnd;
        wbAt[d.dest.kind][d.dest.index] = wbCycle;
        if (d.dest.kind === 'R') this.finalRegisterR[d.dest.index] = writeValue;
        else this.finalRegisterF[d.dest.index] = writeValue;
      }
      previousWbCycle = wbCycle;

      const stallCycles = [];
      for (let c = ifCycle + 1; c < idCycle; c++) stallCycles.push(c);
      for (let c = idCycle + 1; c < exStart; c++) stallCycles.push(c);
      for (let c = exEnd + 1; c < memStart; c++) stallCycles.push(c);
      for (let c = memEnd + 1; c < wbCycle; c++) stallCycles.push(c);

      const record = {
        uid: uid++, text: ins.text, pc: pc, iteration: iteration,
        IF: ifCycle, ID: idCycle, EX: exCycles, exLabels: exLabels, MEM: memCycles, WB: wbCycle,
        stallCycles: stallCycles, address: address, addressSize: size,
        writeValue: writeValue, storeValue: storeValue,
        destKind: d.dest ? d.dest.kind : null, destIndex: d.dest ? d.dest.index : null,
        op: d.op, flushed: false, note: ''
      };
      if (writesRegister) lastWriter[d.dest.kind][d.dest.index] = record;

      if (wawWith) {
        const regName = d.dest.kind + d.dest.index;
        this.hazards.push({
          type: 'WAW', cycle: wbCycle, uids: [wawWith.uid, record.uid],
          message: 'WAW hazard on ' + regName + ': "' + record.text + '" writes back in cycle ' + wbCycle +
            (wbCycle === wawWith.WB ? ', the same cycle as' : ', before') + ' the earlier "' + wawWith.text + '".'
        });
        record.note = this.appendNote(record.note, 'WAW on ' + regName + ' with "' + wawWith.text + '"');
      }

      // ---- control hazards
      const extra = [];
      let nextPc = pc + 1;
      fetchAt = 0;
      if (cls === 'branch' || cls === 'branchz') {
        const a = this.currentRegisterValue('R', d.srcs[0].index);
        const b = cls === 'branch' ? this.currentRegisterValue('R', d.srcs[1].index) : 0;
        const taken = d.info.cond(a, b);
        const target = this.resolveTarget(ins, d.label);
        const resolveEnd = resolveInID ? idCycle : exEnd;
        record.taken = taken;
        record.target = target;
        record.resolvedIn = resolveEnd;
        nextPc = taken ? target : pc + 1;

        if (opt.branchPolicy === 'stall') {
          fetchAt = resolveEnd + 1;
          record.note = this.appendNote(record.note, 'Fetch stalled until resolved in cycle ' + resolveEnd +
            ' (' + (taken ? 'taken' : 'not taken') + ')');
        } else {
          let predicted;
          if (opt.branchPolicy === 'predict-taken') predicted = true;
          else if (opt.branchPolicy === 'predict-not-taken') predicted = false;
          else {
            predicted = schedulePredictorBits >= 2;
          }
          record.predictedTaken = predicted;
          let note = 'Predicted ' + (predicted ? 'taken' : 'not taken') + ', resolved ' +
            (taken ? 'taken' : 'not taken') + ' in cycle ' + resolveEnd;
          if (predicted !== taken) {
            this.branchMispredictions++;
            this.flushes++;
            note += ', mispredict -> flush';
            // Wrong-path fetches: one while the branch is in ID, one more if it resolves in EX.
            const wrongCycles = [idCycle];
            if (!resolveInID && exStart > idCycle && exStart <= resolveEnd) wrongCycles.push(exStart);
            let wrongPc = predicted ? target : pc + 1;
            wrongCycles.forEach((cycle) => {
              const wrongIns = this.instructions[wrongPc];
              extra.push({
                uid: uid++, text: wrongIns ? wrongIns.text : '(incorrect instruction)', pc: wrongPc, iteration: null,
                IF: cycle, ID: null, EX: [], exLabels: [], MEM: [], WB: null, stallCycles: [],
                address: null, addressSize: null, writeValue: null, storeValue: null,
                destKind: null, destIndex: null, op: wrongIns ? String(wrongIns.op).toUpperCase() : 'NOP',
                flushed: true, flushedAt: resolveEnd + 1,
                note: 'Wrong-path fetch, squashed when "' + ins.text + '" resolved in cycle ' + resolveEnd
              });
              wrongPc++;
            });
            fetchAt = resolveEnd + 1;
          }
          record.note = this.appendNote(record.note, note);
        }
        schedulePredictorBits = taken
          ? Math.min(3, schedulePredictorBits + 1)
          : Math.max(0, schedulePredictorBits - 1);
      }

      this.dynamic.push(record);
      extra.forEach((r) => this.dynamic.push(r));
      prevIF = ifCycle;
      prevID = idCycle;
      prevEX = exStart;
      pc = nextPc;
    }

    if (guard >= 10000 && pc >= 0 && pc < this.instructions.length) {
      this.error = 'Stopped after 10000 dynamic instructions (possible infinite loop).';
    }

    // ---- structural hazard: several register writes in the same WB cycle (Exercise 2, cycle 11)
    const writersByCycle = new Map();
    this.dynamic.forEach((r) => {
      if (r.flushed || !r.destKind || (r.destKind === 'R' && r.destIndex === 0)) return;
      if (!writersByCycle.has(r.WB)) writersByCycle.set(r.WB, []);
      writersByCycle.get(r.WB).push(r);
    });
    writersByCycle.forEach((list, cycle) => {
      if (list.length < 2) return;
      this.hazards.push({
        type: 'structural', cycle: cycle, uids: list.map((r) => r.uid),
        message: 'Structural hazard in cycle ' + cycle + ': ' + list.length + ' instructions (' +
          list.map((r) => r.text).join(', ') + ') write back to the register file at the same time.'
      });
      list.forEach((r) => { r.note = this.appendNote(r.note, 'WB port conflict in cycle ' + cycle); });
    });
    this.hazards.sort((x, y) => x.cycle - y.cycle);

    this.registerR[0] = 0;
    this.finalRegisterR[0] = 0;
    this.cache.reset();
    this.totalCycles = this.dynamic.reduce((max, r) => {
      return Math.max(max, r.flushed ? r.flushedAt : r.WB);
    }, 0);
  }

  appendNote(note, text) {
    return note ? note + '; ' + text : text;
  }

  /* ------------------------------------------------------------------ analysis helpers */

  /* Exercise 1A: RAW dependencies inside the loop body (nearest earlier writer). */
  listDependencies() {
    const decoded = this.instructions.map((ins) => this.decode(ins));
    const deps = [];
    decoded.forEach((d, i) => {
      const seen = {};
      d.srcs.forEach((s) => {
        const name = s.kind + s.index;
        if ((s.kind === 'R' && s.index === 0) || seen[name]) return;
        seen[name] = true;
        for (let j = i - 1; j >= 0; j--) {
          const w = decoded[j].dest;
          if (w && w.kind === s.kind && w.index === s.index) {
            deps.push({
              consumer: i, producer: j, register: name,
              text: name + ' in ' + d.op + ' depends on ' + name + ' from ' + decoded[j].op + ' before'
            });
            break;
          }
        }
      });
    });
    return deps;
  }

  /* Text timing diagram in the style of the assignment (F D X M W, s = stall, M1..M7 / A1..A4). */
  timingTable(options) {
    const o = options || {};
    const from = o.from || 0;
    const rows = this.dynamic.slice(from, from + (o.count || 12));
    if (!rows.length) return '';
    const cellsOf = (r) => {
      const cells = {};
      cells[r.IF] = 'F';
      if (r.flushed) return cells;
      r.stallCycles.forEach((c) => { cells[c] = 's'; });
      cells[r.ID] = 'D';
      r.EX.forEach((c, i) => { cells[c] = r.exLabels[i] === 'EX' ? 'X' : r.exLabels[i]; });
      r.MEM.forEach((c) => { cells[c] = 'M'; });
      cells[r.WB] = 'W';
      return cells;
    };
    const maps = rows.map(cellsOf);
    const names = rows.map((r) => (r.flushed ? '(flushed) ' : '') + r.text);
    const first = Math.min.apply(null, rows.map((r) => r.IF));
    const last = Math.max.apply(null, maps.map((m) => Math.max.apply(null, Object.keys(m).map(Number))));
    const nameWidth = Math.max.apply(null, names.map((n) => n.length)) + 2;
    let header = ''.padEnd(nameWidth);
    for (let c = first; c <= last; c++) header += String(c).padEnd(4);
    const lines = [header.trimEnd()];
    rows.forEach((r, i) => {
      let line = names[i].padEnd(nameWidth);
      for (let c = first; c <= last; c++) line += (maps[i][c] || '').padEnd(4);
      lines.push(line.trimEnd());
    });
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------ cycle stepping */

  snapshot() {
    return {
      cycle: this.cycle,
      registerR: this.registerR.slice(),
      registerF: this.registerF.slice(),
      dynamic: JSON.parse(JSON.stringify(this.dynamic)),
      hazards: this.hazards.slice(),
      cache: this.cache.getSnapshot(),
      memory: this.memory.snapshot(),
      predictorBits: this.predictorBits,
      logs: this.logs.slice(),
      branchMispredictions: this.branchMispredictions,
      flushes: this.flushes,
      options: JSON.parse(JSON.stringify(this.options))
    };
  }

  step() {
    if (this.finished) return this.snapshot();
    this.cycle++;
    this.logs = [];

    this.dynamic.forEach((record) => {
      if (record.flushed) {
        if (record.flushedAt === this.cycle) this.log('Flushed wrong-path instruction "' + record.text + '"');
        return;
      }
      const info = Pipeline.OPCODES[record.op];
      if (info && record.MEM[0] === this.cycle) {
        if (info.cls === 'store') {
          this.cache.write(record.address, this.encodeBytes(record.storeValue, record.op, record.addressSize));
          this.log('Store memory access at address ' + record.address);
        } else if (info.cls === 'load') {
          const result = this.cache.read(record.address, record.addressSize);
          const value = this.decodeBytes(result && result.bytes, record.op);
          if (value !== null) record.writeValue = value;
          this.log((result && result.hit ? 'Cache HIT' : 'Cache MISS') + ' at address ' + record.address);
        }
      }
      if (record.WB === this.cycle && record.destKind) {
        if (record.destKind === 'R' && record.destIndex !== 0) this.registerR[record.destIndex] = record.writeValue;
        if (record.destKind === 'F') this.registerF[record.destIndex] = record.writeValue;
      }
      if (record.resolvedIn === this.cycle) {
        if (record.op === 'BEQ' || record.op === 'BNE' || record.op === 'BEQZ' || record.op === 'BNEZ') {
          this.predictorBits = record.taken
            ? Math.min(3, this.predictorBits + 1)
            : Math.max(0, this.predictorBits - 1);
          record.resolvedCycle = this.cycle;
        }
        this.log('"' + record.text + '": ' + record.note);
      }
    });

    this.hazards.forEach((h) => { if (h.cycle === this.cycle) this.log(h.message); });

    this.registerR[0] = 0;
    this.cache.advanceCycle();
    this.history.push(this.snapshot());
    if (this.cycle >= this.totalCycles) {
      this.finished = true;
      this.cache.flush();
    }
    return this.snapshot();
  }

  runToEnd() {
    for (let i = 0; i < 10000 && !this.finished; i++) this.step();
    return this.snapshot();
  }
}

Pipeline.DEFAULTS = {
  forwarding: true,                 // full forwarding / bypassing
  branchPolicy: 'predict-not-taken', // 'stall' | 'predict-not-taken' | 'predict-taken' | 'dynamic' (2-bit)
  branchResolveStage: 'ID',          // where the branch outcome is known: 'ID' or 'EX'
  wbConflict: 'detect',              // 'detect' = report WB-port conflicts (Exercise 2); 'stall' = one write port
  idealMemory: true,                 // MEM always takes 1 cycle; false = use the cache's latency
  fpLatencies: {},                   // e.g. { 'MUL.D': 7, 'ADD.D': 4 }; falls back to config.latencies
  fpPipelined: { ADD: true, MUL: true, DIV: false }
};

Pipeline.FP_DEFAULT_LATENCY = { 'ADD.D': 4, 'SUB.D': 4, 'MUL.D': 7, 'DIV.D': 24 };
Pipeline.FP_STAGE_PREFIX = { ADD: 'A', MUL: 'M', DIV: 'DIV' };

Pipeline.PRESETS = {
  ex1b: { forwarding: false, branchPolicy: 'stall', branchResolveStage: 'EX' },
  ex1c: { forwarding: true, branchPolicy: 'predict-not-taken', branchResolveStage: 'ID' },
  ex1d: { forwarding: true, branchPolicy: 'predict-taken', branchResolveStage: 'ID' },
  ex2: {
    forwarding: true, branchPolicy: 'predict-not-taken', branchResolveStage: 'ID', wbConflict: 'detect',
    fpLatencies: { 'ADD.D': 4, 'SUB.D': 4, 'MUL.D': 7, 'DIV.D': 24 }
  }
};

Pipeline.OPCODES = (() => {
  const table = {};
  const add = (names, info) => names.forEach((name) => { table[name] = Object.assign({ op: name }, info); });
  add(['NOP', '...'], { cls: 'nop' });
  add(['DADD', 'DADDU', 'ADD', 'ADDU'], { cls: 'alu', fn: (a, b) => a + b });
  add(['DSUB', 'DSUBU', 'SUB', 'SUBU'], { cls: 'alu', fn: (a, b) => a - b });
  add(['AND'], { cls: 'alu', fn: (a, b) => a & b });
  add(['OR'], { cls: 'alu', fn: (a, b) => a | b });
  add(['XOR'], { cls: 'alu', fn: (a, b) => a ^ b });
  add(['SLT'], { cls: 'alu', fn: (a, b) => (a < b ? 1 : 0) });
  add(['DADDI', 'DADDIU', 'DADDUI', 'ADDI', 'ADDIU'], { cls: 'alui', fn: (a, b) => a + b });
  add(['SUBI', 'DSUBI'], { cls: 'alui', fn: (a, b) => a - b });
  add(['ANDI'], { cls: 'alui', fn: (a, b) => a & b });
  add(['ORI'], { cls: 'alui', fn: (a, b) => a | b });
  add(['LD'], { cls: 'load', size: 8, kind: 'R' });
  add(['LW'], { cls: 'load', size: 4, kind: 'R' });
  add(['L.D'], { cls: 'load', size: 8, kind: 'F' });
  add(['L.S'], { cls: 'load', size: 4, kind: 'F' });
  add(['SD'], { cls: 'store', size: 8, kind: 'R' });
  add(['SW'], { cls: 'store', size: 4, kind: 'R' });
  add(['S.D'], { cls: 'store', size: 8, kind: 'F' });
  add(['S.S'], { cls: 'store', size: 4, kind: 'F' });
  add(['BEQ'], { cls: 'branch', cond: (a, b) => a === b });
  add(['BNE'], { cls: 'branch', cond: (a, b) => a !== b });
  add(['BEQZ'], { cls: 'branchz', cond: (a) => a === 0 });
  add(['BNEZ'], { cls: 'branchz', cond: (a) => a !== 0 });
  add(['ADD.D'], { cls: 'fp', unit: 'ADD', fn: (a, b) => a + b });
  add(['SUB.D'], { cls: 'fp', unit: 'ADD', fn: (a, b) => a - b });
  add(['MUL.D'], { cls: 'fp', unit: 'MUL', fn: (a, b) => a * b });
  add(['DIV.D'], { cls: 'fp', unit: 'DIV', fn: (a, b) => (b === 0 ? Infinity : a / b) });
  return table;
})();
