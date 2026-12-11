(function () {
  const results = document.getElementById('results');
  function run(name, fn) {
    try { fn(); results.textContent += 'PASS ' + name + '\n'; }
    catch (error) { results.textContent += 'FAIL ' + name + ': ' + error.message + '\n'; }
  }
  function makeEngine(text, seed) {
    const config = new Config();
    config.seed = seed || 123;
    config.validate();
    const parsed = new AssemblyParser().parse(text);
    new AssemblyParser().validateOperands(parsed.instructions);
    const memory = new Memory(config.memorySize);
    memory.seedRandom(config.seed);
    const cache = new Cache(memory, config);
    return new Tomasulo(parsed.instructions, config, memory, cache);
  }
  function runToEnd(engine) {
    for (let i = 0; i < 500 && !engine.finished; i++) engine.step();
    if (!engine.finished) throw new Error('engine did not terminate');
  }

  run('Tomasulo instruction queue starts full and issues FIFO', function () {
    const engine = makeEngine('ADDI R1,R0,#5\nADDI R2,R0,#6\nADDI R3,R0,#7');
    if (engine.queue.length !== 3 || engine.queue[0].ins.text !== 'ADDI R1,R0,#5') {
      throw new Error('instructions were not queued in source order');
    }
    engine.step();
    if (engine.dynamic[0].text !== 'ADDI R1,R0,#5' || engine.queue.length !== 2 ||
        engine.queue[0].ins.text !== 'ADDI R2,R0,#6') {
      throw new Error('successful issue did not remove the FIFO head');
    }
  });

  run('Tomasulo keeps R0 constant zero', function () {
    const engine = makeEngine('ADDI R0,R0,#9\nADDI R1,R0,#1');
    engine.preloadRegisters({ R0: 12 });
    if (engine.registerR[0] !== 0) throw new Error('R0 preload changed the constant-zero register');
    runToEnd(engine);
    if (engine.registerR[0] !== 0 || engine.registerR[1] !== 1) {
      throw new Error('R0 was writable or did not read as zero');
    }
  });

  run('Tomasulo instruction queue obeys configured capacity and refills', function () {
    const config = new Config();
    config.rsSizes.queue = 5;
    config.validate();
    const parsed = new AssemblyParser().parse(
      'ADDI R1,R0,#1\nADDI R2,R0,#2\nADDI R3,R0,#3\nADDI R4,R0,#4\nADDI R5,R0,#5\n' +
      'ADDI R6,R0,#6\nADDI R7,R0,#7\nADDI R8,R0,#8\nADDI R9,R0,#9\nADDI R10,R0,#10'
    );
    const memory = new Memory(config.memorySize);
    const engine = new Tomasulo(parsed.instructions, config, memory, new Cache(memory, config));
    if (engine.queue.length !== 5) throw new Error('initial queue did not respect configured capacity');
    for (let cycle = 1; cycle <= 5; cycle++) {
      engine.step();
      if (engine.queue.length > 5) throw new Error('queue exceeded configured capacity');
      if (engine.dynamic.length !== cycle) throw new Error('one instruction did not issue on cycle ' + cycle);
    }
    runToEnd(engine);
    if (engine.dynamic.length !== 10) throw new Error('not all instructions were fetched and issued');
  });

  run('Tomasulo RAW chain', function () {
    const engine = makeEngine('ADDI R1,R0,#5\nADDI R2,R1,#3\nADDI R3,R2,#1');
    runToEnd(engine);
    if (engine.registerR[1] !== 5 || engine.registerR[2] !== 8 || engine.registerR[3] !== 9) throw new Error('wrong integer result');
  });

  run('Tomasulo FP RAW and WAW', function () {
    const engine = makeEngine('L.D F0,0(R0)\nADD.D F2,F0,F4\nMUL.D F2,F2,F6');
    engine.registerF[4] = 2;
    engine.registerF[6] = 3;
    runToEnd(engine);
    if (typeof engine.registerF[2] !== 'number') throw new Error('missing FP result');
  });

  run('Tomasulo load/store clash', function () {
    const engine = makeEngine('ADDI R1,R0,#16\nS.D F0,0(R1)\nL.D F2,0(R1)');
    engine.registerF[0] = 7.25;
    runToEnd(engine);
    if (engine.registerF[2] !== 7.25) throw new Error('load did not read stored value');
  });

  run('Tomasulo load execution uses cache latency only', function () {
    const engine = makeEngine('L.D F0,0(R0)');
    engine.config.latencies.LOAD = 8;
    runToEnd(engine);
    const record = engine.dynamic[0];
    if (record.issue !== 1 || record.execStart !== 2 || record.execEnd !== 12 || record.write !== 13) {
      throw new Error('unexpected load timing: ' + JSON.stringify(record));
    }
  });

  run('Tomasulo address clashes delay memory issue', function () {
    const loadThenStore = makeEngine('L.D F0,0(R0)\nS.D F2,0(R0)');
    runToEnd(loadThenStore);
    if (loadThenStore.dynamic[1].issue < loadThenStore.dynamic[0].execEnd) {
      throw new Error('conflicting store issued before the load completed');
    }

    const storeThenLoad = makeEngine('S.D F0,0(R0)\nL.D F2,0(R0)');
    runToEnd(storeThenLoad);
    if (storeThenLoad.dynamic[1].issue < storeThenLoad.dynamic[0].write) {
      throw new Error('conflicting load issued before the store completed');
    }

    const independent = makeEngine('L.D F0,0(R0)\nL.D F2,16(R0)');
    runToEnd(independent);
    if (independent.dynamic[1].issue !== 2) throw new Error('independent load did not issue in the next cycle');
  });

  run('Tomasulo two different memory operations', function () {
    const engine = makeEngine('ADDI R1,R0,#16\nADDI R2,R0,#32\nL.D F0,0(R1)\nL.D F2,0(R2)');
    runToEnd(engine);
    if (engine.loadBuffers.some((row) => row.busy)) throw new Error('loads did not finish');
  });

  run('Tomasulo starts at most two independent memory operations per cycle', function () {
    const engine = makeEngine('L.D F0,0(R0)\nL.D F2,16(R0)\nL.D F4,32(R0)');
    engine.instructions.forEach((ins, index) => {
      if (!engine.issue(ins, { pc: index, fetchOrder: index + 1, iteration: 0 })) {
        throw new Error('independent load failed to issue');
      }
    });
    engine.startMemoryOperations();
    const active = engine.loadBuffers.filter((station) => station.state === 'MEM').length;
    if (active !== 2) throw new Error('expected two independent loads to start, got ' + active);
    if (engine.loadBuffers.filter((station) => station.state === 'MEM_READY').length !== 1) {
      throw new Error('third load should wait for a memory execution slot');
    }
    engine.startMemoryOperations();
    if (engine.loadBuffers.filter((station) => station.state === 'MEM').length !== 2) {
      throw new Error('more than two memory operations executed simultaneously');
    }
    engine.loadBuffers.find((station) => station.state === 'MEM').remaining = 1;
    engine.progressAndFinish();
    engine.startMemoryOperations();
    if (engine.loadBuffers.filter((station) => station.state === 'MEM').length !== 2) {
      throw new Error('waiting load did not start after a memory slot became free');
    }

    const sameBlock = makeEngine('L.D F0,0(R0)\nL.D F2,8(R0)');
    sameBlock.instructions.forEach((ins, index) => {
      sameBlock.issue(ins, { pc: index, fetchOrder: index + 1, iteration: 0 });
    });
    sameBlock.startMemoryOperations();
    if (sameBlock.loadBuffers.filter((station) => station.state === 'MEM').length !== 1) {
      throw new Error('operations to the same cache block executed simultaneously');
    }
  });

  run('Tomasulo cache repeated access', function () {
    const engine = makeEngine('L.D F0,0(R0)');
    runToEnd(engine);
    const result = engine.cache.read(0, 8);
    if (!result.hit || engine.cache.misses < 1) throw new Error('cache counters wrong');
  });

  run('Tomasulo CDB conflict oldest wins', function () {
    const engine = makeEngine('ADDI R1,R0,#1\nADDI R2,R0,#2');
    engine.config.latencies.ADDI = 1;
    runToEnd(engine);
    if (engine.registerR[1] !== 1 || engine.registerR[2] !== 2) throw new Error('CDB results wrong');
  });

  run('Tomasulo WAR writes remain independent', function () {
    const engine = makeEngine('ADDI R1,R0,#10\nADDI R2,R1,#2\nADDI R1,R2,#1');
    runToEnd(engine);
    if (engine.registerR[1] !== 13 || engine.registerR[2] !== 12) throw new Error('WAR/WAW result wrong');
  });

  run('Tomasulo STORE write occurs one cycle after memory execution', function () {
    const engine = makeEngine('ADDI R1,R0,#16\nS.D F0,0(R1)');
    engine.preloadRegisters({ R1: 16 });
    engine.registerF[0] = 7.25;
    runToEnd(engine);
    const store = engine.dynamic.find((record) => /S\.D/.test(record.text));
    if (store.execEnd === null || store.write !== store.execEnd + 1) {
      throw new Error('STORE write timing wrong: ' + JSON.stringify(store));
    }
  });

  run('Tomasulo STORE write timing remains next-cycle for varied cache latency', function () {
    [1, 4, 10].forEach((latency) => {
      const engine = makeEngine('S.D F0,0(R0)');
      engine.registerF[0] = latency + 0.5;
      engine.cache.config.hitLatency = latency;
      runToEnd(engine);
      const store = engine.dynamic[0];
      if (store.write !== store.execEnd + 1) {
        throw new Error('STORE write did not follow execution with latency ' + latency);
      }
    });
  });

  run('Tomasulo CDB broadcasts one ready instruction per cycle', function () {
    const engine = makeEngine('ADDI R1,R0,#1\nADDI R2,R0,#2\nADDI R3,R0,#3');
    engine.config.cdbWidth = 3;
    engine.config.latencies.ADDI = 1;
    runToEnd(engine);
    const writes = engine.dynamic.map((record) => record.write).filter((cycle) => cycle !== null);
    const byCycle = {};
    writes.forEach((cycle) => { byCycle[cycle] = (byCycle[cycle] || 0) + 1; });
    if (Object.keys(byCycle).some((cycle) => byCycle[cycle] !== 1)) {
      throw new Error('more than one CDB broadcast occurred in a cycle');
    }
  });

  run('Tomasulo STORE waits for FP producer and tracks cache-block conflicts', function () {
    const addStore = makeEngine('ADD.D F2,F0,F4\nS.D F2,0(R0)');
    addStore.registerF[0] = 1;
    addStore.registerF[4] = 2;
    addStore.issue(addStore.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    addStore.issue(addStore.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 });
    const addStation = addStore.storeBuffers.find((station) => station.busy);
    if (!addStation || addStation.Qk !== 'Add1') {
      throw new Error('STORE did not wait for ADD.D producer tag');
    }

    const mulStore = makeEngine('MUL.D F2,F0,F4\nS.D F2,0(R0)');
    mulStore.registerF[0] = 2;
    mulStore.registerF[4] = 3;
    mulStore.issue(mulStore.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    mulStore.issue(mulStore.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 });
    const mulStation = mulStore.storeBuffers.find((station) => station.busy);
    if (!mulStation || mulStation.Qk !== 'Mult1') {
      throw new Error('STORE did not wait for MUL.D producer tag');
    }

    const different = makeEngine('S.D F0,0(R0)\nS.D F2,' + 16 + '(R0)');
    different.registerF[0] = 1;
    different.registerF[2] = 2;
    different.issue(different.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    different.issue(different.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 });
    different.startMemoryOperations();
    if (different.storeBuffers.filter((station) => station.state === 'MEM').length !== 2) {
      throw new Error('two stores in different cache blocks did not use both slots');
    }

    const same = makeEngine('S.D F0,0(R0)\nS.D F2,8(R0)');
    same.registerF[0] = 1;
    same.registerF[2] = 2;
    same.issue(same.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    same.issue(same.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 });
    same.startMemoryOperations();
    if (same.storeBuffers.filter((station) => station.state === 'MEM').length !== 1) {
      throw new Error('two stores in the same cache block were both started');
    }
  });

  run('Tomasulo STORE starts the cycle after LOAD CDB broadcast', function () {
    const engine = makeEngine('L.D F2,0(R0)\nS.D F2,16(R0)');
    runToEnd(engine);
    const load = engine.dynamic.find((record) => record.op === 'L.D');
    const store = engine.dynamic.find((record) => record.op === 'S.D');
    if (!load || !store || store.execStart !== load.write + 1) {
      throw new Error('STORE did not start on the cycle after LOAD CDB write');
    }
  });

  run('Tomasulo initially-ready ADD and STORE operands keep existing timing', function () {
    const engine = makeEngine('ADD.D F2,F0,F4\nS.D F6,16(R0)');
    engine.registerF[0] = 1;
    engine.registerF[4] = 2;
    engine.registerF[6] = 3.5;
    runToEnd(engine);
    const add = engine.dynamic.find((record) => record.op === 'ADD.D');
    const store = engine.dynamic.find((record) => record.op === 'S.D');
    if (add.execStart !== add.issue + 1) {
      throw new Error('initially-ready ADD scheduling changed');
    }
    if (store.execStart !== store.issue + 1) {
      throw new Error('initially-ready STORE scheduling changed');
    }
  });

  run('Tomasulo ADD and MUL dependencies start after CDB wake cycle', function () {
    const engine = makeEngine('ADD.D F2,F0,F4\nMUL.D F6,F2,F8');
    engine.registerF[0] = 1;
    engine.registerF[4] = 2;
    engine.registerF[8] = 3;
    runToEnd(engine);
    const add = engine.dynamic.find((record) => record.op === 'ADD.D');
    const mul = engine.dynamic.find((record) => record.op === 'MUL.D');
    if (mul.execStart !== add.write + 1) {
      throw new Error('MUL did not start in the cycle after ADD CDB broadcast');
    }
  });

  run('Tomasulo STORE stalls behind older LOAD at the same address', function () {
    const engine = makeEngine('L.D F0,0(R0)\nS.D F2,0(R0)');
    engine.registerF[2] = 3.5;
    if (!engine.issue(engine.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 })) {
      throw new Error('LOAD failed to issue');
    }
    if (engine.issue(engine.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 })) {
      throw new Error('STORE issued while older LOAD was incomplete');
    }
  });

  run('Tomasulo LOAD stalls behind older STORE at the same address', function () {
    const engine = makeEngine('S.D F0,0(R0)\nL.D F2,0(R0)');
    engine.registerF[0] = 3.5;
    if (!engine.issue(engine.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 })) {
      throw new Error('STORE failed to issue');
    }
    if (engine.issue(engine.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 })) {
      throw new Error('LOAD issued while older STORE was incomplete');
    }
  });

  run('Tomasulo example STORE waits until older LOAD is complete', function () {
    const engine = makeEngine('L.D F0,0(R1)\nMUL.D F2,F0,F4\nADD.D F2,F2,F6\nS.D F2,0(R1)');
    engine.preloadRegisters({ R1: 0 });
    engine.registerF[4] = 2;
    engine.registerF[6] = 3;
    runToEnd(engine);
    const load = engine.dynamic.find((record) => record.op === 'L.D');
    const store = engine.dynamic.find((record) => record.op === 'S.D');
    if (!load || !store || store.issue <= load.write) {
      throw new Error('STORE issued before older LOAD CDB completion: ' + JSON.stringify({ load: load, store: store }));
    }
  });

  run('Tomasulo memory ordering compares exact effective addresses', function () {
    const sameLoadStore = makeEngine('L.D F0,0(R1)\nS.D F2,0(R1)');
    sameLoadStore.preloadRegisters({ R1: 16 });
    sameLoadStore.registerF[2] = 5;
    sameLoadStore.issue(sameLoadStore.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    if (sameLoadStore.issue(sameLoadStore.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 })) {
      throw new Error('STORE with the same address issued behind an incomplete LOAD');
    }

    const diffLoadStore = makeEngine('L.D F0,0(R1)\nS.D F2,8(R1)');
    diffLoadStore.preloadRegisters({ R1: 16 });
    diffLoadStore.registerF[2] = 5;
    diffLoadStore.issue(diffLoadStore.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    if (!diffLoadStore.issue(diffLoadStore.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 })) {
      throw new Error('STORE with a different address was stalled');
    }

    const sameStoreLoad = makeEngine('S.D F0,0(R1)\nL.D F2,0(R1)');
    sameStoreLoad.preloadRegisters({ R1: 16 });
    sameStoreLoad.registerF[0] = 5;
    sameStoreLoad.issue(sameStoreLoad.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    if (sameStoreLoad.issue(sameStoreLoad.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 })) {
      throw new Error('LOAD with the same address issued behind an incomplete STORE');
    }

    const diffStoreLoad = makeEngine('S.D F0,0(R1)\nL.D F2,8(R1)');
    diffStoreLoad.preloadRegisters({ R1: 16 });
    diffStoreLoad.registerF[0] = 5;
    diffStoreLoad.issue(diffStoreLoad.instructions[0], { pc: 0, fetchOrder: 1, iteration: 0 });
    if (!diffStoreLoad.issue(diffStoreLoad.instructions[1], { pc: 1, fetchOrder: 2, iteration: 0 })) {
      throw new Error('LOAD with a different address was stalled');
    }
  });
})();
