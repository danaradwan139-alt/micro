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
    this.fetchPc = 0;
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
    this.fillQueue();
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

  makeQueueEntry(pc) {
    const ins = this.instructions[pc];
    const entry = { ins: ins, pc: pc, fetchOrder: this.nextFetchOrder++ };
    this.pcVisits[pc] = (this.pcVisits[pc] || 0) + 1;
    entry.iteration = this.pcVisits[pc] - 1;
    return entry;
  }

  makeQueueFrom(pc) {
    this.queue = [];
    this.fetchPc = pc;
    this.fillQueue();
  }

  fillQueue() {
    const capacity = this.config.rsSizes.queue;
    while (this.queue.length < capacity && this.fetchPc < this.instructions.length) {
      this.queue.push(this.makeQueueEntry(this.fetchPc));
      this.fetchPc++;
    }
    this.pc = this.queue.length ? this.queue[0].pc : this.instructions.length;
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
    this.registerR[0] = 0;
  }

  log(message) {
    this.logs.push({ cycle: this.cycle, message: message });
  }

  snapshot() {
    return {
      cycle: this.cycle,
      pc: this.pc,
      fetchPc: this.fetchPc,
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
    return this.queue.length === 0 && this.allStationsFree();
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

    if (candidates.length === 0) return;

    const eligible = candidates.filter((station) => !this.hasOlderUnresolvedBranch(station.uid));
    if (eligible.length === 0) return;

    // The CDB has one broadcast port in this simulator.
    const winner = eligible[0];
    eligible.slice(1).forEach((loser) => {
      this.log('CDB conflict: ' + winner.name + ' wins, ' + loser.name + ' waits');
    });
    this.broadcastStation(winner);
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

  memorySizeFor(op) {
    return (op === 'LW' || op === 'SW' || op === 'L.S' || op === 'S.S') ? 4 : 8;
  }

  startMemoryOperations() {
    let activeOperations = 0;
    const activeBlocks = new Set();
    this.loadBuffers.concat(this.storeBuffers).forEach((station) => {
      if (station.busy && station.state === 'MEM') {
        activeOperations++;
        activeBlocks.add(Math.floor(station.address / this.config.blockSize));
      }
    });
    this.loadBuffers.slice().sort((a, b) => a.uid - b.uid).forEach((station) => {
      if (activeOperations >= 2 || !station.busy || station.state !== 'MEM_READY') return;
      if (this.hasOlderUnresolvedBranch(station.uid)) {
        this.log('Wrong-path wait: load ' + station.uid + ' is blocked by an unresolved older branch');
        return;
      }
      try {
        station.address = this.checkAddress(station.address, station.addressSize);
      } catch (error) {
        this.error = error.message;
        throw error;
      }
      const block = Math.floor(station.address / this.config.blockSize);
      if (activeBlocks.has(block)) return;
      const cacheResult = this.cache.read(station.address, station.addressSize);
      station.remaining = cacheResult.latency;
      station.state = 'MEM';
      station.execStart = this.cycle;
      station.note = cacheResult.hit ? 'HIT' : 'MISS';
      const record = this.dynamic.find((item) => item.uid === station.uid);
      if (record) record.execStart = this.cycle;
      if (cacheResult.bytes) {
        const view = new DataView(cacheResult.bytes.buffer);
        if (station.addressSize === 4 && station.op === 'L.S') station.loadValue = view.getFloat32(0, true);
        else if (station.addressSize === 4) station.loadValue = view.getUint32(0, true);
        else if (station.destKind === 'F') station.loadValue = view.getFloat64(0, true);
        else station.loadValue = Number(view.getBigInt64(0, true));
      } else {
        station.loadValue = null;
      }
      activeOperations++;
      activeBlocks.add(block);
      this.log((cacheResult.hit ? 'Cache HIT' : 'Cache MISS') + ': load ' + station.address);
    });

    this.storeBuffers.slice().sort((a, b) => a.uid - b.uid).forEach((station) => {
      if (activeOperations >= 2 || !station.busy || station.state !== 'MEM_READY') return;
      if (this.hasOlderUnresolvedBranch(station.uid)) {
        this.log('Wrong-path wait: store ' + station.uid + ' is blocked by an unresolved older branch');
        return;
      }
      if (!station.dataReady) return;
      if (station.valueReadyCycle !== null && this.cycle <= station.valueReadyCycle) return;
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
      const block = Math.floor(station.address / this.config.blockSize);
      if (activeBlocks.has(block)) return;
      const cacheResult = this.cache.write(station.address, bytes);
      station.remaining = cacheResult.latency;
      station.state = 'MEM';
      station.execStart = this.cycle;
      station.note = cacheResult.hit ? 'HIT' : 'MISS';
      const record = this.dynamic.find((item) => item.uid === station.uid);
      if (record) record.execStart = this.cycle;
      activeOperations++;
      activeBlocks.add(block);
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

      if (station.group === 'STORE' && station.state === 'MEM_DONE') {
        station.write = this.cycle;
        station.state = 'DONE_WRITE';
        const record = this.dynamic.find((item) => item.uid === station.uid);
        if (record) record.write = this.cycle;
        this.pendingFree.push(station);
        return;
      }

      if (station.state !== 'MEM') return;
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
          station.state = 'MEM_DONE';
          station.execEnd = this.cycle;
          const record = this.dynamic.find((item) => item.uid === station.uid);
          if (record) { record.execEnd = this.cycle; record.note = station.note; }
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
    if (record) {
      record.predictedTaken = branch.predictedTaken;
      record.taken = branch.branchTaken;
      record.resolvedCycle = this.cycle;
    }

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

    this.rebuildQi();
    this.makeQueueFrom(branch.branchTaken ? branch.target : branch.pc + 1);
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
    if (this.flushedThisCycle || this.queue.length === 0) return;
    const entry = this.queue[0];
    if ((entry.ins.op === 'BEQ' || entry.ins.op === 'BNE') && entry.predictedTaken === undefined) {
      entry.predictedTaken = this.predictorBits >= 2;
      entry.nextPc = entry.predictedTaken ? entry.ins.target : entry.pc + 1;
    }

    if (!this.issue(entry.ins, entry)) return;
    this.queue.shift();
    if ((entry.ins.op === 'BEQ' || entry.ins.op === 'BNE') && entry.predictedTaken) {
      this.makeQueueFrom(entry.nextPc);
    }
    this.fillQueue();
  }

  issue(ins, metadata) {
    metadata = metadata || {};
    const isLoad = ['LW', 'LD', 'L.D', 'L.S'].indexOf(ins.op) !== -1;
    const isStore = ['SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1;
    const memoryInfo = isLoad || isStore ? this.prepareMemoryIssue(ins, isLoad) : null;
    if (memoryInfo === false) return false;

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
    station.valueReadyCycle = null;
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
    const record = { uid: uid, text: ins.text, op: ins.op, pc: ins.pc, iteration: iteration, issue: this.cycle,
      execStart: null, execEnd: null, write: null, flushed: false, note: '',
      predictedTaken: metadata.predictedTaken };
    this.dynamic.push(record);

    if (isLoad) {
      this.issueLoad(station, ins, memoryInfo);
    } else if (isStore) {
      this.issueStore(station, ins, memoryInfo);
    } else if (ins.op === 'BEQ' || ins.op === 'BNE') {
      this.issueBranch(station, ins);
    } else {
      this.issueALU(station, ins);
    }
    return true;
  }

  prepareMemoryIssue(ins, isLoad) {
    const parsedAddress = this.parser.parseAddress(ins.args[1]);
    const baseIndex = parseInt(parsedAddress.base.slice(1), 10);
    if (baseIndex !== 0 && this.qiR[baseIndex]) {
      this.log('Issue stall: ' + (isLoad ? 'load' : 'store') + ' waits for base register ' + parsedAddress.base);
      return false;
    }

    const baseValue = baseIndex === 0 ? 0 : this.registerR[baseIndex];
    const address = baseValue + parsedAddress.offset;
    const size = this.memorySizeFor(ins.op);
    const olderMemory = this.loadBuffers.concat(this.storeBuffers)
      .filter((station) => station.busy && station.uid < this.nextUid);
    for (let i = 0; i < olderMemory.length; i++) {
      const older = olderMemory[i];
      const isConflictCandidate = isLoad ? older.group === 'STORE' : true;
      const record = this.dynamic.find((item) => item.uid === older.uid);
      const isComplete = older.state === 'DONE_WRITE' && (!record || record.write !== this.cycle);
      if (isConflictCandidate && !isComplete && older.address !== null && address === older.address) {
        this.log('Address-clash wait: ' + (isLoad ? 'load' : 'store') + ' cannot issue before older memory operation ' + older.uid + ' completes');
        return false;
      }
    }
    return { address: address, size: size, base: parsedAddress.base, baseValue: baseValue, offset: parsedAddress.offset };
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

  issueLoad(station, ins, memoryInfo) {
    station.destKind = ['L.D', 'L.S'].indexOf(ins.op) !== -1 ? 'F' : 'R';
    station.dest = this.parser.parseRegister(ins.args[0], station.destKind);
    station.address = memoryInfo.address;
    station.addressSize = memoryInfo.size;
    station.offset = memoryInfo.offset;
    station.base = memoryInfo.base;
    station.baseValue = memoryInfo.baseValue;
    station.baseReady = true;
    if (!(station.destKind === 'R' && station.dest === 0)) {
      if (!this.hasOlderUnresolvedBranch(station.uid)) {
        this.setQi(station.destKind, station.dest, station.name);
      }
    } else {
      station.dest = null;
    }
    station.state = 'MEM_READY';
  }

  issueStore(station, ins, memoryInfo) {
    const sourceKind = ['S.D', 'S.S'].indexOf(ins.op) !== -1 ? 'F' : 'R';
    station.destKind = null;
    station.sourceKind = sourceKind;
    station.dest = null;
    station.address = memoryInfo.address;
    station.addressSize = memoryInfo.size;
    const sourceIndex = this.parser.parseRegister(ins.args[0], sourceKind);
    station.offset = memoryInfo.offset;
    station.base = memoryInfo.base;
    station.baseValue = memoryInfo.baseValue;
    station.baseReady = true;
    if (sourceKind === 'F') {
      if (this.qiF[sourceIndex]) station.Qk = this.qiF[sourceIndex];
      else { station.Vk = this.registerF[sourceIndex]; station.dataReady = true; }
    } else {
      if (sourceIndex === 0) { station.Vk = 0; station.dataReady = true; }
      else if (this.qiR[sourceIndex]) station.Qk = this.qiR[sourceIndex];
      else { station.Vk = this.registerR[sourceIndex]; station.dataReady = true; }
    }
    station.state = 'MEM_READY';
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
      queue: this.queue.map((entry) => entry.ins.text)
    };
  }
}
