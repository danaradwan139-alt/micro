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
