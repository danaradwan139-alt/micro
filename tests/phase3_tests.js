(function () {
  const results = document.getElementById('results');
  function run(name, fn) {
    try { fn(); results.textContent += 'PASS ' + name + '\n'; }
    catch (error) { results.textContent += 'FAIL ' + name + ': ' + error.message + '\n'; }
  }
  function makeEngine(text) {
    const config = new Config();
    config.validate();
    const parsed = new AssemblyParser().parse(text);
    new AssemblyParser().validateOperands(parsed.instructions);
    const memory = new Memory(config.memorySize);
    memory.seedRandom(config.seed);
    const cache = new Cache(memory, config);
    return new Tomasulo(parsed.instructions, config, memory, cache);
  }
  function runToEnd(engine) {
    for (let i = 0; i < 1000 && !engine.finished; i++) engine.step();
    if (!engine.finished) throw new Error('engine did not terminate');
  }

  run('Tomasulo loop taken then not-taken', function () {
    const engine = makeEngine(
      'ADDI R1,R0,#0\n' +
      'ADDI R2,R0,#2\n' +
      'LOOP:\nADDI R1,R1,#1\n' +
      'BNE R1,R2,LOOP\n' +
      'ADDI R3,R0,#7'
    );
    runToEnd(engine);
    if (engine.registerR[1] !== 2) throw new Error('loop count wrong: ' + engine.registerR[1]);
    if (engine.registerR[3] !== 7) throw new Error('wrong-path instruction committed: ' + engine.registerR[3]);
    if (engine.branchMispredictions < 1) throw new Error('expected final-iteration misprediction');
  });

  run('Tomasulo no-loop taken branch', function () {
    const engine = makeEngine(
      'ADDI R1,R0,#1\n' +
      'ADDI R2,R0,#1\n' +
      'BEQ R1,R2,TARGET\n' +
      'ADDI R3,R0,#99\n' +
      'TARGET:\nADDI R4,R0,#5'
    );
    runToEnd(engine);
    if (engine.registerR[4] !== 5) throw new Error('taken branch target wrong');
    if (engine.registerR[3] !== 0) throw new Error('wrong-path instruction committed');
  });

  run('Tomasulo not-taken branch mispredict flush', function () {
    const engine = makeEngine(
      'ADDI R1,R0,#1\n' +
      'ADDI R2,R0,#1\n' +
      'BNE R1,R2,NEXT\n' +
      'ADDI R3,R0,#99\n' +
      'NEXT:\nADDI R4,R0,#5'
    );
    runToEnd(engine);
    if (engine.registerR[4] !== 5) throw new Error('fall-through or target wrong');
    if (engine.registerR[3] !== 99) throw new Error('correct fall-through instruction was not restored');
    if (engine.branchMispredictions !== 1) throw new Error('expected misprediction');
  });

  run('Tomasulo branch predictor saturates', function () {
    const engine = makeEngine('ADDI R1,R0,#1\nBEQ R1,R0,NEXT\nNEXT:\nADDI R2,R0,#1');
    engine.step();
    if (engine.predictorBits !== 3) throw new Error('predictor should start strongly taken');
    runToEnd(engine);
    const branch = engine.dynamic.find((record) => record.op === 'BEQ');
    if (engine.predictorBits !== 2) throw new Error('not-taken branch did not decrement the counter');
    if (!branch || branch.predictedTaken !== true || branch.taken !== false || branch.resolvedCycle === undefined) {
      throw new Error('branch prediction result was not recorded at execution');
    }

    const taken = makeEngine('BEQ R0,R0,NEXT\nNEXT:\nADDI R2,R0,#1');
    runToEnd(taken);
    if (taken.predictorBits !== 3) throw new Error('taken branch did not saturate at 11');
  });
})();
