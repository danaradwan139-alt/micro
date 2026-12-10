(function () {
  const results = document.getElementById('results');
  function run(name, fn) {
    try { fn(); results.textContent += 'PASS ' + name + '\n'; }
    catch (error) { results.textContent += 'FAIL ' + name + ': ' + error.message + '\n'; }
  }
  function makeEngine(text, regs) {
    const config = new Config();
    config.validate();
    const parsed = new AssemblyParser().parse(text);
    new AssemblyParser().validateOperands(parsed.instructions);
    const memory = new Memory(config.memorySize);
    memory.seedRandom(config.seed);
    const cache = new Cache(memory, config);
    const engine = new Pipeline(parsed.instructions, config, memory, cache);
    engine.preloadRegisters(regs || {});
    return engine;
  }
  function runToEnd(engine) {
    engine.runToEnd();
    if (!engine.finished) throw new Error('pipeline did not terminate');
  }
  function lastMemoryCycle(record) {
    return record.MEM[record.MEM.length - 1];
  }

  run('Pipeline RAW forwarding', function () {
    const engine = makeEngine('ADDI R1,R0,#5\nADDI R2,R1,#3\nADDI R3,R2,#1');
    runToEnd(engine);
    if (engine.registerR[1] !== 5 || engine.registerR[2] !== 8 || engine.registerR[3] !== 9) throw new Error('wrong forwarding result');
  });

  run('Pipeline FP forwarding and DIV pipelining', function () {
    const engine = makeEngine('ADD.D F2,F0,F4\nMUL.D F6,F2,F4\nADD.D F8,F6,F4', { F0: 2, F4: 3 });
    runToEnd(engine);
    if (engine.registerF[2] !== 5 || engine.registerF[6] !== 15 || engine.registerF[8] !== 18) throw new Error('wrong FP forwarding result');
  });

  run('Pipeline load forwarding', function () {
    const engine = makeEngine('L.D F0,0(R0)\nADD.D F2,F0,F4', { F4: 2.5 });
    runToEnd(engine);
    if (typeof engine.registerF[2] !== 'number') throw new Error('missing load-forward result');
  });

  run('Pipeline store then load', function () {
    const engine = makeEngine('ADDI R1,R0,#16\nS.D F0,0(R1)\nL.D F2,0(R1)', { F0: 7.25 });
    runToEnd(engine);
    if (engine.registerF[2] !== 7.25) throw new Error('store/load mismatch');
  });

  run('Pipeline branch corrected PC', function () {
    const engine = makeEngine('ADDI R1,R0,#1\nADDI R2,R0,#1\nBEQ R1,R2,TARGET\nADDI R3,R0,#99\nTARGET:\nADDI R4,R0,#5');
    runToEnd(engine);
    if (engine.registerR[3] !== 0 || engine.registerR[4] !== 5) throw new Error('branch result wrong');
  });

  run('Pipeline dynamic predictor updates when branch resolves', function () {
    const engine = makeEngine('BNE R0,R0,NEXT\nNEXT:\nADDI R1,R0,#1');
    engine.setOptions({ branchPolicy: 'dynamic' });
    const branch = engine.dynamic.find((record) => record.op === 'BNE');
    if (engine.predictorBits !== 3) throw new Error('predictor should start at 11');
    if (!branch || branch.predictedTaken !== true || branch.taken !== false) {
      throw new Error('branch did not use the global 2-bit prediction counter');
    }
    while (engine.cycle < branch.resolvedIn) engine.step();
    if (engine.predictorBits !== 2 || branch.resolvedCycle !== engine.cycle) {
      throw new Error('counter did not update at branch resolution');
    }
  });

  run('Pipeline loop taken then not-taken', function () {
    const engine = makeEngine('ADDI R1,R0,#0\nADDI R2,R0,#3\nLOOP:\nADDI R1,R1,#1\nBNE R1,R2,LOOP');
    runToEnd(engine);
    if (engine.registerR[1] !== 3) throw new Error('loop count wrong: ' + engine.registerR[1]);
  });

  run('Pipeline WAW write port separation', function () {
    const engine = makeEngine('DIV.D F2,F0,F4\nADD.D F2,F6,F8', { F0: 8, F4: 2, F6: 3, F8: 4 });
    const older = engine.dynamic[0];
    const younger = engine.dynamic[1];
    if (younger.EX[0] > older.EX[older.EX.length - 1]) {
      throw new Error('younger independent FP operation did not overlap the older DIV');
    }
    if (younger.WB < older.WB) throw new Error('younger instruction was scheduled to write back first');
    runToEnd(engine);
    if (engine.registerF[2] !== 7) throw new Error('WAW result wrong');
    if (!engine.hazards.some((hazard) => hazard.type === 'WAW')) {
      throw new Error('WAW hazard was not reported');
    }

    const independent = makeEngine('DIV.D F2,F0,F4\nADD.D F6,F6,F8', { F0: 8, F4: 2, F6: 3, F8: 4 });
    const independentOlder = independent.dynamic[0];
    const independentYounger = independent.dynamic[1];
    if (independentYounger.EX[0] > independentOlder.EX[independentOlder.EX.length - 1]) {
      throw new Error('independent ADD did not overlap the older DIV');
    }
    if (independentYounger.WB < independentOlder.WB) {
      throw new Error('independent younger instruction wrote back before the older instruction');
    }
    runToEnd(independent);
    if (independent.registerF[2] !== 4 || independent.registerF[6] !== 7) {
      throw new Error('independent ordered writeback produced incorrect values');
    }

    engine.setOptions({ wbConflict: 'stall' });
    const stalledOlder = engine.dynamic[0];
    const stalledYounger = engine.dynamic[1];
    if (stalledYounger.WB <= stalledOlder.WB) {
      throw new Error('single write-port mode did not order the WAW writes');
    }
    runToEnd(engine);
    if (engine.registerF[2] !== 7) throw new Error('single write-port WAW result wrong');
  });

  run('Pipeline preserves same-cycle write-port behavior with pipelined FP units', function () {
    const source = 'MUL.D F2,F0,F4\nADD.D F6,F0,F4';
    const registers = { F0: 2, F4: 3 };
    const detect = makeEngine(source, registers);
    detect.setOptions({ fpLatencies: { 'MUL.D': 5, 'ADD.D': 4 }, wbConflict: 'detect' });
    const detectOlder = detect.dynamic[0];
    const detectYounger = detect.dynamic[1];
    if (detectYounger.EX[0] > detectOlder.EX[detectOlder.EX.length - 1]) {
      throw new Error('independent FP units stopped overlapping');
    }
    if (detectOlder.WB !== detectYounger.WB) {
      throw new Error('detect mode did not preserve the same-cycle write-port case');
    }
    runToEnd(detect);
    if (!detect.hazards.some((hazard) => hazard.type === 'structural')) {
      throw new Error('same-cycle writes were not reported as a structural hazard');
    }
    if (detect.registerF[2] !== 6 || detect.registerF[6] !== 5) {
      throw new Error('same-cycle writes did not update both destination registers');
    }

    const stall = makeEngine(source, registers);
    stall.setOptions({ fpLatencies: { 'MUL.D': 5, 'ADD.D': 4 }, wbConflict: 'stall' });
    if (stall.dynamic[1].WB <= stall.dynamic[0].WB) {
      throw new Error('stall mode did not separate the register writes');
    }
    runToEnd(stall);
    if (stall.registerF[2] !== 6 || stall.registerF[6] !== 5) {
      throw new Error('stall-mode writes did not preserve both results');
    }
  });

  run('Pipeline cache hit miss counters', function () {
    const engine = makeEngine('L.D F0,0(R0)\nL.D F2,0(R0)');
    runToEnd(engine);
    if (engine.cache.misses < 1) throw new Error('missing cache miss');
  });

  run('Pipeline loads do not wait for older loads at the same address', function () {
    const engine = makeEngine('L.D F0,0(R1)\nL.D F2,0(R2)', { R1: 64, R2: 64 });
    engine.setOptions({ idealMemory: false });
    const older = engine.dynamic[0];
    const younger = engine.dynamic[1];
    if (younger.MEM[0] >= lastMemoryCycle(older)) {
      throw new Error('younger same-address load waited for an older load');
    }
  });

  run('Pipeline load waits for an older store at the same effective address', function () {
    const engine = makeEngine('S.D F2,64(R0)\nL.D F0,0(R1)', { R1: 64, F2: 7.25 });
    engine.setOptions({ idealMemory: false });
    const store = engine.dynamic[0];
    const load = engine.dynamic[1];
    if (store.address !== load.address) throw new Error('test addresses are not equal');
    if (load.MEM[0] <= lastMemoryCycle(store)) {
      throw new Error('load did not wait for the older same-address store to complete');
    }
    runToEnd(engine);
    if (engine.registerF[0] !== 7.25) throw new Error('load did not observe the older store value');
  });

  run('Pipeline store waits for older loads and stores at the same effective address', function () {
    const loadThenStore = makeEngine('L.D F0,0(R1)\nS.D F2,64(R0)', { R1: 64, F2: 9.25 });
    loadThenStore.setOptions({ idealMemory: false });
    if (loadThenStore.dynamic[1].MEM[0] <= lastMemoryCycle(loadThenStore.dynamic[0])) {
      throw new Error('store did not wait for the older same-address load to complete');
    }

    const storeThenStore = makeEngine('S.D F2,64(R0)\nS.D F3,0(R1)', { R1: 64, F2: 1.5, F3: 2.5 });
    storeThenStore.setOptions({ idealMemory: false });
    if (storeThenStore.dynamic[1].MEM[0] <= lastMemoryCycle(storeThenStore.dynamic[0])) {
      throw new Error('store did not wait for the older same-address store to complete');
    }
  });

  run('Pipeline different effective addresses do not wait for memory dependencies', function () {
    const engine = makeEngine('L.D F0,0(R1)\nS.D F2,8(R1)', { R1: 64, F2: 3.5 });
    engine.setOptions({ idealMemory: false });
    const load = engine.dynamic[0];
    const store = engine.dynamic[1];
    if (load.address === store.address) throw new Error('test addresses are not distinct');
    if (store.MEM[0] >= lastMemoryCycle(load)) {
      throw new Error('different-address store waited for the older load');
    }
    runToEnd(engine);
    if (engine.memory.readDouble(72) !== 3.5) {
      throw new Error('independent store to a pending cache block was lost');
    }
  });
})();
