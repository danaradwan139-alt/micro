/* Tomasulo engine for dynamic scheduling, renaming, CDB write-back and memory ordering. */
class Tomasulo {
  constructor(instructions, config, memory, cache) {
    this.instructions = instructions || [];
    this.config = config || new Config();
    this.memory = memory || new Memory(this.config.memorySize);
    this.cache = cache || new Cache(this.memory, this.config);
    this.parser = new AssemblyParser();
    this.reset();
  }

  reset() {
    this.config.validate();
    this.cycle = 0;
    this.pc = 0;
    this.nextUid = 1;
    this.finished = false;
    this.error = null;
    this.logs = [];
    this.queue = [];
    this.dynamic = [];
    this.history = [];
    this.registerR = new Array(32).fill(0);
    this.registerF = new Array(32).fill(0);
    this.qiR = new Array(32).fill(null);
    this.qiF = new Array(32).fill(null);
    this.pendingFree = [];
    this.nextFetchOrder = 1;
    this.pcVisits = {};
    this.predictorBits = 3;
    this.branchMispredictions = 0;
    this.flushes = 0;

    this.fpAdd = this.makeStations('FPADD', 'Add', this.config.rsSizes.fpAdd);
    this.fpMul = this.makeStations('FPMUL', 'Mult', this.config.rsSizes.fpMul);
    this.intStations = this.makeStations('INT', 'Int', this.config.rsSizes.int);
    this.loadBuffers = this.makeStations('LOAD', 'Load', this.config.rsSizes.load);
    this.storeBuffers = this.makeStations('STORE', 'Store', this.config.rsSizes.store);
  }

  makeStations(group, prefix, count) {
    const stations = [];
    for (let i = 0; i < count; i++) {
      stations.push({
        name: prefix + (i + 1), group: group, busy: false, op: null, uid: null,
        Vj: null, Vk: null, Qj: null, Qk: null, address: null, addressSize: null,
        remaining: 0, state: 'FREE', issueCycle: null, execStart: null,
        execEnd: null, write: null, dest: null, destKind: null,
        base: null, offset: 0, valueReadyCycle: null
      });
    }
    return stations;
  }

  preloadRegisters(regs) {
    Object.keys(regs || {}).forEach((name) => {
      const match = /^([RF])(\d+)$/i.exec(name);
      if (!match) throw new Error('Invalid register name "' + name + '".');
      const kind = match[1].toUpperCase();
      const index = parseInt(match[2], 10);
      if (index < 0 || index > 31) throw new Error('Register index out of range: "' + name + '".');
      if (kind === 'R') this.registerR[index] = regs[name];
      else this.registerF[index] = regs[name];
    });
  }

  log(message) {
    this.logs.push({ cycle: this.cycle, message: message });
  }

  snapshot() {
    return {
      cycle: this.cycle,
      pc: this.pc,
      registerR: this.registerR.slice(),
      registerF: this.registerF.slice(),
      qiR: this.qiR.slice(),
      qiF: this.qiF.slice(),
      cache: this.cache.getSnapshot(),
      memory: this.memory.snapshot(),
      dynamic: JSON.parse(JSON.stringify(this.dynamic)),
      queue: this.queue.slice(),
      logs: this.logs.slice(),
      predictorBits: this.predictorBits,
      pcVisits: Object.assign({}, this.pcVisits),
      nextUid: this.nextUid,
      nextFetchOrder: this.nextFetchOrder,
      branchMispredictions: this.branchMispredictions,
      flushes: this.flushes,
      stations: this.getSnapshotRows()
    };
  }

  allStationsFree() {
    return this.fpAdd.concat(this.fpMul, this.intStations, this.loadBuffers, this.storeBuffers).every((station) => !station.busy);
  }

  isTerminated() {
    return this.pc >= this.instructions.length && this.queue.length === 0 && this.allStationsFree();
  }

  step() {
    if (this.finished) return this.snapshot();
    if (this.cycle >= 200000) throw new Error('Safety limit exceeded: 200000 cycles.');
    this.cycle++;
    this.logs = [];
    this.pendingFree = [];
    this.flushedThisCycle = false;

    this.broadcastCDB();
    this.startExecution();
    this.progressAndFinish();
    this.resolveBranches();
    this.fetchAndIssue();
    this.freeStations();
    this.cache.advanceCycle();
    this.history.push(this.snapshot());

    if (this.isTerminated()) {
      this.finished = true;
      this.cache.flush();
    }
    return this.snapshot();
  }

  broadcastCDB() {
    const candidates = [];
    this.fpAdd.concat(this.fpMul, this.intStations, this.loadBuffers).forEach((station) => {
      if (station.busy && station.state === 'DONE' && station.write === null &&
          station.op !== 'BEQ' && station.op !== 'BNE') {
        candidates.push(station);
      }
    });
    candidates.sort((a, b) => a.uid - b.uid);

    candidates.forEach((station, index) => {
      if (station.op === 'BEQ' || station.op === 'BNE') return;
      if (this.hasOlderUnresolvedBranch(station.uid)) return;
      if (index >= this.config.cdbWidth) return;
      for (let loserIndex = index + 1; loserIndex < candidates.length; loserIndex++) {
        this.log('CDB conflict: ' + station.name + ' wins, ' + candidates[loserIndex].name + ' waits');
      }
      this.broadcastStation(station);
    });
  }

  broadcastStation(station) {
    if (station.destKind === 'R') {
      if (this.qiR[station.dest] === station.name) {
        this.registerR[station.dest] = station.Vj;
        this.qiR[station.dest] = null;
      }
    } else if (station.destKind === 'F') {
      if (this.qiF[station.dest] === station.name) {
        this.registerF[station.dest] = station.Vj;
        this.qiF[station.dest] = null;
      }
    }
    this.updateWaitingStations(station.name, station.Vj);
    station.write = this.cycle;
    station.state = 'DONE_WRITE';
    const record = this.dynamic.find((item) => item.uid === station.uid);
    if (record) record.write = this.cycle;
    this.pendingFree.push(station);
  }

  updateWaitingStations(tag, value) {
    const all = this.fpAdd.concat(this.fpMul, this.intStations, this.loadBuffers, this.storeBuffers);
    all.forEach((station) => {
      if (station.Qj === tag) {
        station.Vj = value;
        station.Qj = null;
        station.valueReadyCycle = this.cycle;
        if (station.group === 'LOAD' || station.group === 'STORE') {
          station.baseValue = value;
          station.baseReady = true;
          station.state = station.group === 'LOAD' ? 'ADDRESS' : 'ADDRESS';
        }
      }
      if (station.Qk === tag) {
        station.Vk = value;
        station.Qk = null;
        station.valueReadyCycle = this.cycle;
        if (station.group === 'STORE') station.dataReady = true;
      }
      if (station.group !== 'LOAD' && station.group !== 'STORE' && station.state === 'WAIT' &&
          station.Qj === null && station.Qk === null && station.busy) {
        station.state = 'READY';
      }
    });
  }

  startExecution() {
    const units = { FPADD: 1, FPMUL: 1, INT: 1 };
    Object.keys(units).forEach((group) => {
      let starts = 0;
      const stations = group === 'FPADD' ? this.fpAdd : group === 'FPMUL' ? this.fpMul : this.intStations;
      const ordered = stations.slice().sort((a, b) => (a.issueCycle || Infinity) - (b.issueCycle || Infinity));
      ordered.forEach((station) => {
        if (starts >= units[group] || !station.busy || station.state !== 'READY') return;
        if (station.Qj !== null || station.Qk !== null) return;
        if (this.cycle < station.issueCycle + 1) return;
        const readyCycle = Math.max(
          station.issueReadyCycle || station.issueCycle,
          station.valueReadyCycle || station.issueCycle
        );
        if (this.cycle < readyCycle + 1) return;
        this.startALU(station);
        starts++;
      });
    });

    this.startAddressCalculations();
    this.startMemoryOperations();
  }

  startALU(station) {
    station.state = 'EXEC';
    station.execStart = this.cycle;
    station.remaining = this.latencyFor(station.op);
    const record = this.dynamic.find((item) => item.uid === station.uid);
    if (record) record.execStart = this.cycle;
  }

  latencyFor(op) {
    if (op === 'ADD.D' || op === 'SUB.D') return this.config.latencies[op];
    if (op === 'MUL.D' || op === 'DIV.D') return this.config.latencies[op];
    if (op === 'ADDI' || op === 'DADDI' || op === 'DADDUI') return this.config.latencies.ADDI;
    if (op === 'SUBI' || op === 'DSUBI') return this.config.latencies.SUBI;
    return this.config.latencies.BRANCH;
  }

  startAddressCalculations() {
    let loadStarted = false;
    this.loadBuffers.slice().sort((a, b) => a.uid - b.uid).forEach((station) => {
      if (loadStarted || !station.busy || station.state !== 'ADDRESS') return;
      if (station.baseReady !== true) return;
      station.address = station.baseValue + station.offset;
      station.remaining = this.config.latencies.LOAD;
      station.state = 'ADDRESS_EXEC';
      station.execStart = this.cycle;
      station.addressSize = this.memorySizeFor(station.op);
      loadStarted = true;
    });

    let storeStarted = false;
    this.storeBuffers.slice().sort((a, b) => a.uid - b.uid).forEach((station) => {
      if (storeStarted || !station.busy || station.state !== 'ADDRESS') return;
      if (station.baseReady !== true) return;
      station.address = station.baseValue + station.offset;
      station.remaining = this.config.latencies.STORE;
      station.state = 'ADDRESS_EXEC';
      station.execStart = this.cycle;
      station.addressSize = this.memorySizeFor(station.op);
      storeStarted = true;
    });
  }

  memorySizeFor(op) {
    return (op === 'LW' || op === 'SW' || op === 'L.S' || op === 'S.S') ? 4 : 8;
  }

  startMemoryOperations() {
    let memoryStarts = 0;
    this.loadBuffers.slice().sort((a, b) => a.uid - b.uid).forEach((station) => {
      if (memoryStarts >= 2 || !station.busy || station.state !== 'MEM_READY') return;
      if (this.hasOlderUnresolvedBranch(station.uid)) {
        this.log('Wrong-path wait: load ' + station.uid + ' is blocked by an unresolved older branch');
        return;
      }
      if (!this.loadAddressAllowed(station)) return;
      try {
        station.address = this.checkAddress(station.address, station.addressSize);
      } catch (error) {
        this.error = error.message;
        throw error;
      }
      const cacheResult = this.cache.read(station.address, station.addressSize);
      station.remaining = cacheResult.latency;
      station.state = 'MEM';
      station.note = cacheResult.hit ? 'HIT' : 'MISS';
      if (cacheResult.bytes) {
        const view = new DataView(cacheResult.bytes.buffer);
        if (station.addressSize === 4 && station.op === 'L.S') station.loadValue = view.getFloat32(0, true);
        else if (station.addressSize === 4) station.loadValue = view.getUint32(0, true);
        else if (station.destKind === 'F') station.loadValue = view.getFloat64(0, true);
        else station.loadValue = Number(view.getBigInt64(0, true));
      } else {
        station.loadValue = null;
      }
      memoryStarts++;
      this.log((cacheResult.hit ? 'Cache HIT' : 'Cache MISS') + ': load ' + station.address);
    });

    this.storeBuffers.slice().sort((a, b) => a.uid - b.uid).forEach((station) => {
      if (memoryStarts >= 2 || !station.busy || station.state !== 'MEM_READY') return;
      if (this.hasOlderUnresolvedBranch(station.uid)) {
        this.log('Wrong-path wait: store ' + station.uid + ' is blocked by an unresolved older branch');
        return;
      }
      if (!station.dataReady || !this.storeAddressAllowed(station)) return;
      let bytes;
      try {
        station.address = this.checkAddress(station.address, station.addressSize);
        if (station.addressSize === 4) {
          bytes = new Uint8Array(4);
          if (station.op === 'S.S') new DataView(bytes.buffer).setFloat32(0, Number(station.Vk), true);
          else new DataView(bytes.buffer).setUint32(0, Number(station.Vk) >>> 0, true);
        } else if (station.sourceKind === 'F') {
          bytes = new Uint8Array(8);
          new DataView(bytes.buffer).setFloat64(0, Number(station.Vk), true);
        } else {
          bytes = new Uint8Array(8);
          new DataView(bytes.buffer).setBigInt64(0, BigInt(station.Vk), true);
        }
      } catch (error) {
        this.error = error.message;
        throw error;
      }
      const cacheResult = this.cache.write(station.address, bytes);
      station.remaining = cacheResult.latency;
      station.state = 'MEM';
      station.note = cacheResult.hit ? 'HIT' : 'MISS';
      memoryStarts++;
      this.log((cacheResult.hit ? 'Cache HIT' : 'Cache MISS') + ': store ' + station.address);
    });
  }

  progressAndFinish() {
    const all = this.fpAdd.concat(this.fpMul, this.intStations);
    all.forEach((station) => {
      if (!station.busy || station.state !== 'EXEC') return;
      station.remaining--;
      if (station.remaining === 0) {
        station.remaining = 0;
        station.state = 'DONE';
        station.execEnd = this.cycle;
        station.Vj = this.executeALU(station);
        const record = this.dynamic.find((item) => item.uid === station.uid);
        if (record) record.execEnd = this.cycle;
      }
    });

    this.loadBuffers.concat(this.storeBuffers).forEach((station) => {
      if (!station.busy) return;
      if (station.state === 'ADDRESS_EXEC') {
        station.remaining--;
        if (station.remaining === 0) station.state = 'MEM_READY';
      }
    });

    this.loadBuffers.concat(this.storeBuffers).forEach((station) => {
      if (!station.busy || station.state !== 'MEM') return;
      station.remaining--;
      if (station.remaining === 0) {
        if (station.group === 'LOAD') {
          if (station.loadValue === null) {
            const bytes = this.cache.peek(station.address, station.addressSize);
            if (bytes) {
              const view = new DataView(bytes.buffer);
              if (station.addressSize === 4 && station.op === 'L.S') station.loadValue = view.getFloat32(0, true);
              else if (station.addressSize === 4) station.loadValue = view.getUint32(0, true);
              else if (station.destKind === 'F') station.loadValue = view.getFloat64(0, true);
              else station.loadValue = Number(view.getBigInt64(0, true));
            }
          }
          station.Vj = station.loadValue;
          station.state = 'DONE';
          const record = this.dynamic.find((item) => item.uid === station.uid);
          if (record) { record.execEnd = this.cycle; record.note = station.note; }
        } else {
          station.state = 'DONE';
          station.execEnd = this.cycle;
          station.write = this.cycle;
          const record = this.dynamic.find((item) => item.uid === station.uid);
          if (record) { record.write = this.cycle; record.execEnd = this.cycle; record.note = station.note; }
          this.pendingFree.push(station);
        }
      }
    });
  }

  checkAddress(address, size) {
    if (address === null || address === undefined) throw new Error('Invalid effective address.');
    this.memory.checkAlignment(address, size);
    return address;
  }

  rangesOverlap(a, sizeA, b, sizeB) {
    return a < b + sizeB && b < a + sizeA;
  }

  loadAddressAllowed(load) {
    const olderStores = this.storeBuffers.filter((store) => store.busy && store.uid < load.uid);
    for (let i = 0; i < olderStores.length; i++) {
      const store = olderStores[i];
      if (store.address === null) {
        this.log('Address-clash wait: load ' + load.uid + ' waits for store address');
        return false;
      }
      if (store.state !== 'DONE' &&
          this.rangesOverlap(load.address, load.addressSize, store.address, store.addressSize)) {
        this.log('Address-clash wait: load ' + load.uid + ' overlaps older store ' + store.uid);
        return false;
      }
    }
    return true;
  }

  storeAddressAllowed(store) {
    if (this.hasOlderUnresolvedBranch(store.uid)) {
      this.log('Address-clash wait: store ' + store.uid + ' waits for an older unresolved branch');
      return false;
    }
    const older = this.loadBuffers.concat(this.storeBuffers).filter((item) => item.busy && item.uid < store.uid);
    for (let i = 0; i < older.length; i++) {
      const item = older[i];
      if (item.address === null) {
        this.log('Address-clash wait: store ' + store.uid + ' waits for older memory address');
        return false;
      }
      if (item.state === 'MEM') {
        if (this.rangesOverlap(store.address, store.addressSize, item.address, item.addressSize)) {
          this.log('Address-clash wait: store ' + store.uid + ' overlaps older memory operation ' + item.uid);
          return false;
        }
      }
    }
    return true;
  }

  executeALU(station) {
    const a = station.Vj;
    const b = station.Vk;
    switch (station.op) {
      case 'ADD.D': return a + b;
      case 'SUB.D': return a - b;
      case 'MUL.D': return a * b;
      case 'DIV.D': if (b === 0) throw new Error('Division by zero in dynamic instruction ' + station.uid + '.'); return a / b;
      case 'ADDI':
      case 'DADDI':
      case 'DADDUI': return a + station.offset;
      case 'SUBI':
      case 'DSUBI': return a - station.offset;
      case 'BEQ': station.branchTaken = a === b; return 0;
      case 'BNE': station.branchTaken = a !== b; return 0;
      default: return 0;
    }
  }

  hasOlderUnresolvedBranch(uid) {
    return this.intStations.some((station) =>
      station.busy &&
      (station.op === 'BEQ' || station.op === 'BNE') &&
      station.uid < uid &&
      !station.resolved
    );
  }

  resolveBranches() {
    const candidates = this.intStations
      .filter((station) =>
        station.busy &&
        (station.op === 'BEQ' || station.op === 'BNE') &&
        station.state === 'DONE' &&
        !station.resolved
      )
      .sort((a, b) => a.uid - b.uid);

    if (candidates.length === 0) return;
    const branch = candidates.find((candidate) => !this.hasOlderUnresolvedBranch(candidate.uid));
    if (!branch) return;

    branch.resolved = true;
    this.pendingFree.push(branch);
    const record = this.dynamic.find((item) => item.uid === branch.uid);
    const outcome = branch.branchTaken ? 'taken' : 'not taken';
    const predicted = branch.predictedTaken ? 'taken' : 'not taken';
    const mispredicted = branch.predictedTaken !== branch.branchTaken;

    if (branch.branchTaken) this.predictorBits = Math.min(3, this.predictorBits + 1);
    else this.predictorBits = Math.max(0, this.predictorBits - 1);

    if (record) record.note = 'Predicted ' + predicted + ', resolved ' + outcome;
    this.log('Branch ' + branch.uid + ': predicted ' + predicted + ', resolved ' + outcome);

    if (mispredicted) {
      this.branchMispredictions++;
      this.flushes++;
      this.log('Mispredict: flushing instructions younger than branch ' + branch.uid);
      this.flushYounger(branch);
    } else {
      this.rebuildQi();
    }
  }

  flushYounger(branch) {
    const branchRecord = this.dynamic.find((item) => item.uid === branch.uid);
    if (branchRecord) branchRecord.note += ', mispredict';

    this.dynamic.forEach((record) => {
      if (record.uid > branch.uid) {
        record.flushed = true;
        record.note = (record.note ? record.note + '; ' : '') + 'flushed';
      }
    });

    const arrays = [this.fpAdd, this.fpMul, this.intStations, this.loadBuffers, this.storeBuffers];
    arrays.forEach((stations) => {
      stations.forEach((station) => {
        if (station.busy && station.uid > branch.uid) {
          station.busy = false;
          station.op = null;
          station.uid = null;
          station.state = 'FREE';
          station.Qj = null;
          station.Qk = null;
          station.Vj = null;
          station.Vk = null;
          station.address = null;
          station.remaining = 0;
          station.write = null;
          station.resolved = false;
        }
      });
    });

    if (branch.fetchOrder !== undefined) {
      this.queue = this.queue.filter((entry) => entry.fetchOrder <= branch.fetchOrder);
    }

    this.rebuildQi();
    this.pc = branch.branchTaken ? branch.target : branch.pc + 1;
    this.flushedThisCycle = true;
    this.log('Flush complete: PC set to ' + this.pc);
  }

  rebuildQi() {
    this.qiR = new Array(32).fill(null);
    this.qiF = new Array(32).fill(null);
    const surviving = [];
    [this.fpAdd, this.fpMul, this.intStations, this.loadBuffers, this.storeBuffers].forEach((stations) => {
      stations.forEach((station) => {
        if (station.busy && station.dest !== null && station.dest !== undefined &&
            (station.destKind === 'R' || station.destKind === 'F')) {
          surviving.push(station);
        }
      });
    });
    surviving.sort((a, b) => a.uid - b.uid);
    surviving.forEach((station) => this.setQi(station.destKind, station.dest, station.name));
  }

  fetchAndIssue() {
    if (this.flushedThisCycle) return;
    if (this.pc < this.instructions.length && this.queue.length < this.config.rsSizes.queue) {
      const ins = this.instructions[this.pc];
      const fetchPc = this.pc;
      const fetchOrder = this.nextFetchOrder++;
      const entry = { ins: ins, pc: fetchPc, fetchOrder: fetchOrder };
      if (ins.op === 'BEQ' || ins.op === 'BNE') {
        entry.predictedTaken = this.predictorBits >= 2;
        entry.nextPc = entry.predictedTaken ? ins.target : fetchPc + 1;
      }
      this.queue.push(entry);
      this.pcVisits[fetchPc] = (this.pcVisits[fetchPc] || 0) + 1;
      entry.iteration = this.pcVisits[fetchPc] - 1;
      this.pc++;
      if (entry.predictedTaken !== undefined) this.pc = entry.nextPc;
    }

    if (this.queue.length > 0) {
      const entry = this.queue[0];
      if (this.issue(entry.ins, entry)) this.queue.shift();
    }
  }

  issue(ins, metadata) {
    metadata = metadata || {};
    let station = null;
    if (['ADD.D', 'SUB.D'].indexOf(ins.op) !== -1) station = this.fpAdd.find((item) => !item.busy);
    else if (['MUL.D', 'DIV.D'].indexOf(ins.op) !== -1) station = this.fpMul.find((item) => !item.busy);
    else if (['ADDI', 'DADDI', 'DADDUI', 'SUBI', 'DSUBI', 'BEQ', 'BNE'].indexOf(ins.op) !== -1) station = this.intStations.find((item) => !item.busy);
    else if (['LW', 'LD', 'L.D', 'L.S'].indexOf(ins.op) !== -1) station = this.loadBuffers.find((item) => !item.busy);
    else if (['SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1) station = this.storeBuffers.find((item) => !item.busy);
    if (!station) {
      this.log('Issue stall: no free station/buffer for ' + ins.op);
      return false;
    }

    const uid = this.nextUid++;
    station.busy = true;
    station.op = ins.op;
    station.uid = uid;
    station.issueCycle = this.cycle;
    station.issueReadyCycle = this.cycle;
    station.state = 'WAIT';
    station.execStart = null;
    station.execEnd = null;
    station.write = null;
    station.address = null;
    station.addressSize = null;
    station.remaining = 0;
    station.Vj = null;
    station.Vk = null;
    station.Qj = null;
    station.Qk = null;
    station.dest = null;
    station.destKind = null;
    station.baseReady = false;
    station.dataReady = false;
    station.note = '';
    station.predictedTaken = metadata.predictedTaken;
    station.target = ins.target;
    station.pc = ins.pc;
    station.fetchOrder = metadata.fetchOrder;
    station.resolved = false;
    station.branchTaken = null;

    const iteration = metadata.iteration || 0;
    const record = { uid: uid, text: ins.text, pc: ins.pc, iteration: iteration, issue: this.cycle,
      execStart: null, execEnd: null, write: null, flushed: false, note: '' };
    this.dynamic.push(record);

    if (['LW', 'LD', 'L.D', 'L.S'].indexOf(ins.op) !== -1) {
      this.issueLoad(station, ins);
    } else if (['SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1) {
      this.issueStore(station, ins);
    } else if (ins.op === 'BEQ' || ins.op === 'BNE') {
      this.issueBranch(station, ins);
    } else {
      this.issueALU(station, ins);
    }
    return true;
  }

  issueBranch(station, ins) {
    station.destKind = null;
    station.dest = null;
    const src1 = this.parser.parseRegister(ins.args[0], 'R');
    const src2 = this.parser.parseRegister(ins.args[1], 'R');
    this.bindIntegerSource(station, 'Qj', 'Vj', src1);
    this.bindIntegerSource(station, 'Qk', 'Vk', src2);
    if (station.Qj === null && station.Qk === null) station.state = 'READY';
  }

  issueALU(station, ins) {
    const isFP = ['ADD.D', 'SUB.D', 'MUL.D', 'DIV.D'].indexOf(ins.op) !== -1;
    const destKind = isFP ? 'F' : 'R';
    station.destKind = destKind;
    station.dest = this.parser.parseRegister(ins.args[0], destKind);

    if (destKind === 'R' && station.dest === 0) {
      station.dest = 0;
      station.destKind = 'R';
    }

    if (isFP) {
      const src1 = this.parser.parseRegister(ins.args[1], 'F');
      const src2 = this.parser.parseRegister(ins.args[2], 'F');
      this.bindFPSource(station, 'Qj', 'Vj', src1);
      this.bindFPSource(station, 'Qk', 'Vk', src2);
    } else {
      const src = this.parser.parseRegister(ins.args[1], 'R');
      this.bindIntegerSource(station, 'Qj', 'Vj', src);
      station.offset = this.parser.parseImmediate(ins.args[2]);
      station.Vk = null;
    }
    if (destKind === 'R' && station.dest === 0) {
      station.dest = null;
    } else if (!this.hasOlderUnresolvedBranch(station.uid)) {
      this.setQi(destKind, station.dest, station.name);
    }
    if (station.Qj === null && station.destKind !== 'R') station.state = 'READY';
    if (station.Qj === null && station.Qk === null) station.state = 'READY';
  }

  bindFPSource(station, qName, vName, index) {
    const qi = this.qiF[index];
    if (qi) station[qName] = qi;
    else station[vName] = this.registerF[index];
  }

  bindIntegerSource(station, qName, vName, index) {
    if (index === 0) {
      station[vName] = 0;
    } else if (this.qiR[index]) {
      station[qName] = this.qiR[index];
    } else {
      station[vName] = this.registerR[index];
    }
  }

  setQi(kind, index, tag) {
    if (kind === 'R') this.qiR[index] = tag;
    else this.qiF[index] = tag;
  }

  issueLoad(station, ins) {
    station.destKind = ['L.D', 'L.S'].indexOf(ins.op) !== -1 ? 'F' : 'R';
    station.dest = this.parser.parseRegister(ins.args[0], station.destKind);
    const address = this.parser.parseAddress(ins.args[1]);
    station.offset = address.offset;
    station.base = address.base;
    const baseIndex = parseInt(address.base.slice(1), 10);
    if (baseIndex === 0) {
      station.baseValue = 0;
      station.baseReady = true;
    } else if (this.qiR[baseIndex]) {
      station.baseReady = false;
      station.Qj = this.qiR[baseIndex];
    } else {
      station.baseValue = this.registerR[baseIndex];
      station.baseReady = true;
    }
    if (!(station.destKind === 'R' && station.dest === 0)) {
      if (!this.hasOlderUnresolvedBranch(station.uid)) {
        this.setQi(station.destKind, station.dest, station.name);
      }
    } else {
      station.dest = null;
    }
    station.state = station.baseReady ? 'ADDRESS' : 'WAIT';
  }

  issueStore(station, ins) {
    const sourceKind = ['S.D', 'S.S'].indexOf(ins.op) !== -1 ? 'F' : 'R';
    station.destKind = null;
    station.sourceKind = sourceKind;
    station.dest = null;
    station.addressSize = this.memorySizeFor(ins.op);
    const sourceIndex = this.parser.parseRegister(ins.args[0], sourceKind);
    const address = this.parser.parseAddress(ins.args[1]);
    station.offset = address.offset;
    station.base = address.base;
    const baseIndex = parseInt(address.base.slice(1), 10);
    if (baseIndex === 0) {
      station.baseValue = 0;
      station.baseReady = true;
    } else if (this.qiR[baseIndex]) {
      station.baseReady = false;
      station.Qj = this.qiR[baseIndex];
    } else {
      station.baseValue = this.registerR[baseIndex];
      station.baseReady = true;
    }
    if (sourceKind === 'F') {
      if (this.qiF[sourceIndex]) station.Qk = this.qiF[sourceIndex];
      else { station.Vk = this.registerF[sourceIndex]; station.dataReady = true; }
    } else {
      if (sourceIndex === 0) { station.Vk = 0; station.dataReady = true; }
      else if (this.qiR[sourceIndex]) station.Qk = this.qiR[sourceIndex];
      else { station.Vk = this.registerR[sourceIndex]; station.dataReady = true; }
    }
    station.state = station.baseReady ? 'ADDRESS' : 'WAIT';
  }

  freeStations() {
    this.pendingFree.forEach((station) => {
      if (!station.busy) return;
      station.busy = false;
      station.op = null;
      station.uid = null;
      station.state = 'FREE';
      station.Qj = null;
      station.Qk = null;
      station.Vj = null;
      station.Vk = null;
      station.address = null;
      station.remaining = 0;
      station.write = null;
    });
  }

  getSnapshotRows() {
    return {
      fpAdd: this.fpAdd.map((row) => Object.assign({}, row)),
      fpMul: this.fpMul.map((row) => Object.assign({}, row)),
      intStations: this.intStations.map((row) => Object.assign({}, row)),
      loadBuffers: this.loadBuffers.map((row) => Object.assign({}, row)),
      storeBuffers: this.storeBuffers.map((row) => Object.assign({}, row)),
      queue: this.queue.map((ins) => ins.text)
    };
  }
}
