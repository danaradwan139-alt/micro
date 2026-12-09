/* In-order regular pipeline engine with forwarding, branch prediction and a shared memory port. */
class Pipeline {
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
    this.finished = false;
    this.error = null;
    this.logs = [];
    this.history = [];
    this.dynamic = [];
    this.predictorBits = 3;
    this.branchMispredictions = 0;
    this.flushes = 0;
    this.registerR = new Array(32).fill(0);
    this.registerF = new Array(32).fill(0);
    this.finalRegisterR = this.registerR.slice();
    this.finalRegisterF = this.registerF.slice();
    this.workMemory = this.memory.snapshot();
    this.pcVisits = {};
    this.totalCycles = 0;
    this.buildSchedule();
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
      if (index !== 0 || kind !== 'R') {
        if (kind === 'R') this.finalRegisterR[index] = regs[name];
        else this.finalRegisterF[index] = regs[name];
      }
    });
    this.registerR[0] = 0;
    this.finalRegisterR[0] = 0;
    const initialR = this.registerR.slice();
    const initialF = this.registerF.slice();
    this.buildSchedule();
    this.registerR = initialR;
    this.registerF = initialF;
  }

  log(message) {
    this.logs.push({ cycle: this.cycle, message: message });
  }

  buildSchedule() {
    this.cache.reset();
    this.dynamic = [];
    this.predictorBits = 3;
    this.branchMispredictions = 0;
    this.flushes = 0;

    const availabilityR = new Array(32).fill(0);
    const availabilityF = new Array(32).fill(0);
    let previousId = 0;
    let previousIf = 0;
    let previousMemEnd = 0;
    let wbPortCursor = 0;
    let wbByDestR = new Array(32).fill(0);
    let wbByDestF = new Array(32).fill(0);
    let redirectIf = 0;
    let pc = 0;
    let uid = 1;
    const workMemory = new Memory(this.config.memorySize);
    workMemory.bytes.set(this.memory.bytes);

    for (let guard = 0; guard < 10000; guard++) {
      if (pc < 0 || pc >= this.instructions.length) break;
      const ins = this.instructions[pc];
      const iteration = (this.pcVisits[pc] || 0);
      this.pcVisits[pc] = iteration + 1;

      let ifCycle = Math.max(redirectIf, previousId + 1);
      if (previousIf > 0) ifCycle = Math.max(ifCycle, previousId + 1);
      redirectIf = 0;
      const idCycle = Math.max(ifCycle + 1, previousId + 1);
      let exStart = idCycle + 1;
      let exLength = 1;

      if (['ADD.D', 'SUB.D', 'MUL.D', 'DIV.D'].indexOf(ins.op) !== -1) {
        exLength = this.config.latencies[ins.op];
        const sources = [this.parser.parseRegister(ins.args[1], 'F'), this.parser.parseRegister(ins.args[2], 'F')];
        exStart = Math.max(exStart, availabilityF[sources[0]] + 1, availabilityF[sources[1]] + 1);
      } else if (['ADDI', 'DADDI', 'DADDUI', 'SUBI', 'DSUBI'].indexOf(ins.op) !== -1) {
        exLength = ins.op.indexOf('SUB') !== -1 ? this.config.latencies.SUBI : this.config.latencies.ADDI;
        const source = this.parser.parseRegister(ins.args[1], 'R');
        exStart = Math.max(exStart, availabilityR[source] + 1);
      } else if (ins.op === 'BEQ' || ins.op === 'BNE') {
        exLength = this.config.latencies.BRANCH;
        const sources = [this.parser.parseRegister(ins.args[0], 'R'), this.parser.parseRegister(ins.args[1], 'R')];
        exStart = Math.max(exStart, availabilityR[sources[0]] + 1, availabilityR[sources[1]] + 1);
      } else if (['LW', 'LD', 'L.D', 'L.S', 'SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1) {
        exLength = ins.op.indexOf('S') === 0 || ins.op.indexOf('SW') === 0 || ins.op.indexOf('SD') === 0
          ? this.config.latencies.STORE
          : this.config.latencies.LOAD;
        const address = this.parser.parseAddress(ins.args[1]);
        const baseIndex = parseInt(address.base.slice(1), 10);
        exStart = Math.max(exStart, availabilityR[baseIndex] + 1);
        if (ins.op === 'S.D' || ins.op === 'S.S' || ins.op === 'SW' || ins.op === 'SD') {
          const sourceKind = ins.op === 'S.D' || ins.op === 'S.S' ? 'F' : 'R';
          const sourceIndex = this.parser.parseRegister(ins.args[0], sourceKind);
          exStart = Math.max(exStart, sourceKind === 'F'
            ? availabilityF[sourceIndex] + 1
            : availabilityR[sourceIndex] + 1);
        }
      }

      const exCycles = [];
      for (let c = exStart; c < exStart + exLength; c++) exCycles.push(c);
      const exEnd = exCycles[exCycles.length - 1];
      let memCycles = [exEnd + 1];
      let memStart = exEnd + 1;
      let memEnd = exEnd + 1;
      let memLatency = 1;
      let cacheResultForRecord = null;

      const isMemory = ['LW', 'LD', 'L.D', 'L.S', 'SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1;
      if (isMemory) {
        const addressOperand = this.parser.parseAddress(ins.args[1]);
        const baseIndex = parseInt(addressOperand.base.slice(1), 10);
        const baseValue = this.currentRegisterValue('R', baseIndex);
        const address = baseValue + addressOperand.offset;
        const size = ins.op === 'LW' || ins.op === 'SW' || ins.op === 'L.S' || ins.op === 'S.S' ? 4 : 8;

        memStart = Math.max(exEnd + 1, previousMemEnd + 1);
        memLatency = 1;

        while (this.cache.clock < memStart - previousMemEnd - 1) this.cache.advanceCycle();
        let cacheResult;
        if (ins.op === 'LW' || ins.op === 'LD' || ins.op === 'L.D' || ins.op === 'L.S') {
          cacheResult = this.cache.read(address, size);
          cacheResultForRecord = cacheResult;
        } else {
          const sourceKind = ins.op === 'S.D' || ins.op === 'S.S' ? 'F' : 'R';
          const sourceIndex = this.parser.parseRegister(ins.args[0], sourceKind);
          const value = this.currentRegisterValue(sourceKind, sourceIndex);
          let bytes = new Uint8Array(size);
          const view = new DataView(bytes.buffer);
          if (size === 4 && ins.op === 'S.S') view.setFloat32(0, value, true);
          else if (size === 4) view.setUint32(0, value >>> 0, true);
          else if (sourceKind === 'F') view.setFloat64(0, value, true);
          else view.setBigInt64(0, BigInt(value), true);
          cacheResult = this.cache.write(address, bytes);
        }
        memLatency = cacheResult.latency;
        memEnd = memStart + memLatency - 1;
        memCycles = [];
        for (let c = memStart; c <= memEnd; c++) memCycles.push(c);
        previousMemEnd = memEnd;
      }

      let wbCandidate = memEnd + 1;
      const isFPDest = ['ADD.D', 'SUB.D', 'MUL.D', 'DIV.D', 'L.D', 'L.S'].indexOf(ins.op) !== -1;
      const isRDest = ['ADDI', 'DADDI', 'DADDUI', 'SUBI', 'DSUBI', 'LW', 'LD'].indexOf(ins.op) !== -1;
      let destKind = null;
      let destIndex = null;
      if (isFPDest) {
        destKind = 'F';
        destIndex = this.parser.parseRegister(ins.args[0], 'F');
        wbCandidate = Math.max(wbCandidate, wbByDestF[destIndex] + 1);
      } else if (isRDest) {
        destKind = 'R';
        destIndex = this.parser.parseRegister(ins.args[0], 'R');
        if (destIndex !== 0) wbCandidate = Math.max(wbCandidate, wbByDestR[destIndex] + 1);
      }
      if (destKind) {
        wbCandidate = Math.max(wbCandidate, wbPortCursor + 1);
        wbPortCursor = wbCandidate;
        if (destKind === 'R') wbByDestR[destIndex] = wbCandidate;
        else wbByDestF[destIndex] = wbCandidate;
        if (destKind === 'R') availabilityR[destIndex] = wbCandidate;
        else availabilityF[destIndex] = wbCandidate;
      }

      const stallCycles = [];
      for (let c = previousIf + 1; c < ifCycle; c++) stallCycles.push(c);
      for (let c = ifCycle + 1; c < idCycle; c++) stallCycles.push(c);
      for (let c = idCycle + 1; c < exStart; c++) stallCycles.push(c);

      let address = null;
      let addressSize = null;
      let loadValue = null;
      if (isMemory) {
        const addressOperand = this.parser.parseAddress(ins.args[1]);
        const baseIndex = parseInt(addressOperand.base.slice(1), 10);
        address = this.currentRegisterValue('R', baseIndex) + addressOperand.offset;
        addressSize = ins.op === 'LW' || ins.op === 'SW' || ins.op === 'L.S' || ins.op === 'S.S' ? 4 : 8;
        if (ins.op === 'LW' || ins.op === 'LD' || ins.op === 'L.D' || ins.op === 'L.S') {
          try {
            if (cacheResultForRecord.bytes) {
              const view = new DataView(cacheResultForRecord.bytes.buffer);
              if (ins.op === 'LW') loadValue = view.getUint32(0, true);
              else if (ins.op === 'LD') loadValue = Number(view.getBigInt64(0, true));
              else if (ins.op === 'L.S') loadValue = view.getFloat32(0, true);
              else loadValue = view.getFloat64(0, true);
            }
          } catch (error) {
            throw new Error('Pipeline memory access on line ' + ins.line + ': ' + error.message);
          }
        } else {
          const sourceKind = ins.op === 'S.D' || ins.op === 'S.S' ? 'F' : 'R';
          const sourceIndex = this.parser.parseRegister(ins.args[0], sourceKind);
          const value = this.currentRegisterValue(sourceKind, sourceIndex);
          if (ins.op === 'S.S') workMemory.writeUInt32(address, new Float32Array([value])[0] | 0);
          else if (ins.op === 'S.D') workMemory.writeDouble(address, value);
          else if (ins.op === 'SD') workMemory.writeInt64(address, BigInt(value));
          else workMemory.writeUInt32(address, value >>> 0);
        }
      }

      let writeValue = null;
      if (destKind) {
        writeValue = loadValue !== null ? loadValue : this.executeValue(ins, destKind, destIndex);
        if (destKind === 'R') this.finalRegisterR[destIndex] = writeValue;
        else this.finalRegisterF[destIndex] = writeValue;
      }

      const record = {
        uid: uid++, text: ins.text, pc: ins.pc, iteration: iteration,
        IF: ifCycle, ID: idCycle, EX: exCycles, MEM: memCycles, WB: wbCandidate,
        stallCycles: stallCycles, address: address, addressSize: addressSize,
        writeValue: loadValue !== null && isMemory ? loadValue : writeValue,
        destKind: destKind, destIndex: destIndex, op: ins.op, flushed: false, note: ''
      };

      if (ins.op === 'BEQ' || ins.op === 'BNE') {
        const src1 = this.parser.parseRegister(ins.args[0], 'R');
        const src2 = this.parser.parseRegister(ins.args[1], 'R');
        const taken = ins.op === 'BEQ'
          ? this.currentRegisterValue('R', src1) === this.currentRegisterValue('R', src2)
          : this.currentRegisterValue('R', src1) !== this.currentRegisterValue('R', src2);
        record.taken = taken;
        record.predictedTaken = this.predictorBits >= 2;
        if (taken) this.predictorBits = Math.min(3, this.predictorBits + 1);
        else this.predictorBits = Math.max(0, this.predictorBits - 1);
        record.note = 'Predicted ' + (record.predictedTaken ? 'taken' : 'not taken') +
          ', resolved ' + (taken ? 'taken' : 'not taken');
        if (record.predictedTaken !== taken) {
          this.branchMispredictions++;
          this.flushes++;
          redirectIf = exEnd + 1;
          record.note += ', mispredict';
          pc = taken ? ins.target : ins.pc + 1;
        } else {
          redirectIf = 0;
          pc = taken ? ins.target : ins.pc + 1;
        }
      } else {
        pc++;
      }

      this.dynamic.push(record);
      previousId = idCycle;
      previousIf = ifCycle;
      redirectIf = Math.max(redirectIf, 0);
    }

    this.registerR[0] = 0;
    this.registerF[0] = 0;
    this.finalRegisterR[0] = 0;
    this.finalRegisterF[0] = 0;
    this.cache.reset();
    this.totalCycles = this.dynamic.reduce((max, record) => {
      const lastStage = record.WB || record.MEM[record.MEM.length - 1];
      return Math.max(max, lastStage);
    }, 0);
  }

  currentRegisterValue(kind, index) {
    if (kind === 'R') return index === 0 ? 0 : this.finalRegisterR[index];
    return this.finalRegisterF[index];
  }

  executeValue(ins, destKind, destIndex) {
    if (['LW', 'LD', 'L.D', 'L.S'].indexOf(ins.op) !== -1) return null;
    if (ins.op === 'ADDI' || ins.op === 'DADDI' || ins.op === 'DADDUI') {
      const src = this.parser.parseRegister(ins.args[1], 'R');
      return this.currentRegisterValue('R', src) + this.parser.parseImmediate(ins.args[2]);
    }
    if (ins.op === 'SUBI' || ins.op === 'DSUBI') {
      const src = this.parser.parseRegister(ins.args[1], 'R');
      return this.currentRegisterValue('R', src) - this.parser.parseImmediate(ins.args[2]);
    }
    if (['ADD.D', 'SUB.D', 'MUL.D', 'DIV.D'].indexOf(ins.op) !== -1) {
      const src1 = this.parser.parseRegister(ins.args[1], 'F');
      const src2 = this.parser.parseRegister(ins.args[2], 'F');
      const a = this.currentRegisterValue('F', src1);
      const b = this.currentRegisterValue('F', src2);
      if (ins.op === 'ADD.D') return a + b;
      if (ins.op === 'SUB.D') return a - b;
      if (ins.op === 'MUL.D') return a * b;
      if (b === 0) return Infinity;
      return a / b;
    }
    return null;
  }

  snapshot() {
    return {
      cycle: this.cycle,
      registerR: this.registerR.slice(),
      registerF: this.registerF.slice(),
      dynamic: JSON.parse(JSON.stringify(this.dynamic)),
      cache: this.cache.getSnapshot(),
      memory: this.memory.snapshot(),
      predictorBits: this.predictorBits,
      logs: this.logs.slice(),
      branchMispredictions: this.branchMispredictions,
      flushes: this.flushes
    };
  }

  step() {
    if (this.finished) return this.snapshot();
    this.cycle++;
    this.logs = [];

    this.dynamic.forEach((record) => {
      if (record.MEM.indexOf(this.cycle) !== -1) {
        const ins = this.instructions[record.pc];
        if (!ins) return;
        const isMemory = ['LW', 'LD', 'L.D', 'L.S', 'SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1;
        if (!isMemory) return;
        if (record.MEM[0] === this.cycle) {
          if (['SW', 'SD', 'S.D', 'S.S'].indexOf(ins.op) !== -1) {
            const sourceKind = ins.op === 'S.D' || ins.op === 'S.S' ? 'F' : 'R';
            const sourceIndex = this.parser.parseRegister(ins.args[0], sourceKind);
            const value = sourceKind === 'R' ? this.registerR[sourceIndex] : this.registerF[sourceIndex];
            let bytes = new Uint8Array(record.addressSize);
            const view = new DataView(bytes.buffer);
            if (record.addressSize === 4 && ins.op === 'S.S') view.setFloat32(0, value, true);
            else if (record.addressSize === 4) view.setUint32(0, value >>> 0, true);
            else if (sourceKind === 'F') view.setFloat64(0, value, true);
            else view.setBigInt64(0, BigInt(value), true);
            this.cache.write(record.address, bytes);
            this.log('Store memory access at address ' + record.address);
          } else {
            const result = this.cache.read(record.address, record.addressSize);
            if (result.bytes) {
              const view = new DataView(result.bytes.buffer);
              if (record.addressSize === 4 && ins.op === 'L.S') record.writeValue = view.getFloat32(0, true);
              else if (record.addressSize === 4) record.writeValue = view.getUint32(0, true);
              else if (ins.op === 'LD') record.writeValue = Number(view.getBigInt64(0, true));
              else record.writeValue = view.getFloat64(0, true);
            }
            this.log((result.hit ? 'Cache HIT' : 'Cache MISS') + ' at address ' + record.address);
          }
        }
      }
      if (record.WB === this.cycle && record.destKind) {
        if (record.destKind === 'R' && record.destIndex !== 0) this.registerR[record.destIndex] = record.writeValue;
        if (record.destKind === 'F') this.registerF[record.destIndex] = record.writeValue;
      }
    });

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
