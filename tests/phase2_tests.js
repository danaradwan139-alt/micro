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
})();
