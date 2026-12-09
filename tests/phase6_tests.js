/* End-to-end checks against a deliberately simple sequential interpreter. */
(function () {
  const output = document.getElementById('results');
  let passed = 0;
  let failed = 0;

  function report(name, error) {
    if (error) {
      failed++;
      output.textContent += 'FAIL ' + name + ': ' + error.message + '\n';
    } else {
      passed++;
      output.textContent += 'PASS ' + name + '\n';
    }
  }

  function makeCase(name, source, registers, memoryValues, configure) {
    return {
      name: name,
      source: source,
      registers: registers || {},
      memoryValues: memoryValues || {},
      configure: configure || function () {}
    };
  }

  function createFixture(testCase, EngineType) {
    const config = new Config();
    config.seed = 702;
    config.memorySize = 256;
    testCase.configure(config);
    config.validate();

    const parser = new AssemblyParser();
    const program = parser.parse(testCase.source);
    parser.validateOperands(program.instructions);
    const memory = new Memory(config.memorySize);
    memory.seedRandom(config.seed);
    Object.keys(testCase.memoryValues).forEach((addressText) => {
      const address = Number(addressText);
      const item = testCase.memoryValues[addressText];
      if (item.kind === 'int64') memory.writeInt64(address, BigInt(item.value));
      else memory.writeDouble(address, item.value);
    });
    const cache = new Cache(memory, config);
    const engine = new EngineType(program.instructions, config, memory, cache);
    engine.preloadRegisters(testCase.registers);
    return { engine: engine, memory: memory, program: program, config: config };
  }

  function createReferenceFixture(testCase) {
    const config = new Config();
    config.seed = 702;
    config.memorySize = 256;
    testCase.configure(config);
    config.validate();
    const parser = new AssemblyParser();
    const program = parser.parse(testCase.source);
    parser.validateOperands(program.instructions);
    const memory = new Memory(config.memorySize);
    memory.seedRandom(config.seed);
    Object.keys(testCase.memoryValues).forEach((addressText) => {
      const address = Number(addressText);
      const item = testCase.memoryValues[addressText];
      if (item.kind === 'int64') memory.writeInt64(address, BigInt(item.value));
      else memory.writeDouble(address, item.value);
    });
    return { program: program, memory: memory, config: config };
  }

  function executeReference(program, config, memory, registers) {
    const integer = new Array(32).fill(0);
    const floating = new Array(32).fill(0);
    Object.keys(registers).forEach((name) => {
      const match = /^([RF])(\d+)$/i.exec(name);
      const index = Number(match[2]);
      if (match[1].toUpperCase() === 'R') integer[index] = registers[name];
      else floating[index] = registers[name];
    });
    integer[0] = 0;

    let pc = 0;
    let executed = 0;
    while (pc >= 0 && pc < program.instructions.length) {
      if (++executed > 200000) throw new Error('Reference interpreter exceeded 200000 instructions.');
      const ins = program.instructions[pc];
      let nextPc = pc + 1;
      const op = ins.op;
      if (op === 'ADDI' || op === 'DADDI' || op === 'DADDUI') {
        const dest = parseReg(ins.args[0], 'R');
        const src = parseReg(ins.args[1], 'R');
        if (dest !== 0) integer[dest] = integer[src] + parseImmediate(ins.args[2]);
      } else if (op === 'SUBI' || op === 'DSUBI') {
        const dest = parseReg(ins.args[0], 'R');
        const src = parseReg(ins.args[1], 'R');
        if (dest !== 0) integer[dest] = integer[src] - parseImmediate(ins.args[2]);
      } else if (op === 'ADD.D' || op === 'SUB.D' || op === 'MUL.D' || op === 'DIV.D') {
        const dest = parseReg(ins.args[0], 'F');
        const a = floating[parseReg(ins.args[1], 'F')];
        const b = floating[parseReg(ins.args[2], 'F')];
        if (op === 'ADD.D') floating[dest] = a + b;
        else if (op === 'SUB.D') floating[dest] = a - b;
        else if (op === 'MUL.D') floating[dest] = a * b;
        else {
          if (b === 0) throw new Error('Division by zero on line ' + ins.line + '.');
          floating[dest] = a / b;
        }
      } else if (['LW', 'LD', 'L.D', 'L.S'].indexOf(op) !== -1) {
        const addressInfo = parseAddress(ins.args[1]);
        const address = integer[parseReg(addressInfo.base, 'R')] + addressInfo.offset;
        if (op === 'LW') integer[parseReg(ins.args[0], 'R')] = memory.readUInt32(address);
        else if (op === 'LD') integer[parseReg(ins.args[0], 'R')] = Number(memory.readInt64(address));
        else if (op === 'L.S') floating[parseReg(ins.args[0], 'F')] = memory.view.getFloat32(address, true);
        else floating[parseReg(ins.args[0], 'F')] = memory.readDouble(address);
      } else if (['SW', 'SD', 'S.D', 'S.S'].indexOf(op) !== -1) {
        const addressInfo = parseAddress(ins.args[1]);
        const address = integer[parseReg(addressInfo.base, 'R')] + addressInfo.offset;
        if (op === 'SW') memory.writeUInt32(address, integer[parseReg(ins.args[0], 'R')]);
        else if (op === 'SD') memory.writeInt64(address, BigInt(integer[parseReg(ins.args[0], 'R')]));
        else if (op === 'S.S') memory.view.setFloat32(address, floating[parseReg(ins.args[0], 'F')], true);
        else memory.writeDouble(address, floating[parseReg(ins.args[0], 'F')]);
      } else if (op === 'BEQ' || op === 'BNE') {
        const left = integer[parseReg(ins.args[0], 'R')];
        const right = integer[parseReg(ins.args[1], 'R')];
        const taken = op === 'BEQ' ? left === right : left !== right;
        if (taken) nextPc = ins.target;
      } else {
        throw new Error('Reference interpreter does not support ' + op + '.');
      }
      integer[0] = 0;
      pc = nextPc;
    }
    return { integer: integer, floating: floating, memory: memory };
  }

  function parseReg(text, expectedKind) {
    const parser = new AssemblyParser();
    return parser.parseRegister(text, expectedKind);
  }

  function parseImmediate(text) {
    return new AssemblyParser().parseImmediate(text);
  }

  function parseAddress(text) {
    return new AssemblyParser().parseAddress(text);
  }

  function assertEquivalent(actual, expected, label) {
    for (let i = 0; i < 32; i++) {
      if (!sameNumber(actual.registerR[i], expected.integer[i])) {
        throw new Error(label + ' R' + i + ': got ' + actual.registerR[i] + ', expected ' + expected.integer[i]);
      }
      if (!sameNumber(actual.registerF[i], expected.floating[i])) {
        throw new Error(label + ' F' + i + ': got ' + actual.registerF[i] + ', expected ' + expected.floating[i]);
      }
    }
    const expectedBytes = expected.memory.bytes;
    const actualBytes = actual.memory.bytes;
    if (actualBytes.length !== expectedBytes.length) throw new Error(label + ' memory size differs.');
    for (let i = 0; i < expectedBytes.length; i++) {
      if (actualBytes[i] !== expectedBytes[i]) {
        throw new Error(label + ' memory byte ' + i + ' differs (got ' +
          actualBytes[i] + ', expected ' + expectedBytes[i] + ').');
      }
    }
  }

  function sameNumber(actual, expected) {
    if (actual === expected) return true;
    if (typeof actual !== 'number' || typeof expected !== 'number') return false;
    if (!Number.isFinite(actual) || !Number.isFinite(expected)) return actual === expected;
    return Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(actual), Math.abs(expected));
  }

  function runEngineToEnd(engine, limit) {
    if (engine.runToEnd) {
      engine.runToEnd();
    } else {
      for (let cycle = 0; cycle < (limit || 20000) && !engine.finished; cycle++) engine.step();
    }
    if (!engine.finished) throw new Error('Engine did not terminate.');
    if (engine.cache && engine.cache.flush) engine.cache.flush();
  }

  const cases = [
    makeCase(
      'course example FP load/multiply/add/store loop',
      'ADDI R1,R0,#0\nADDI R2,R0,#32\nLOOP:\nL.D F0,0(R1)\nMUL.D F2,F0,F4\nADD.D F2,F2,F6\nS.D F2,0(R1)\nADDI R1,R1,#8\nBNE R1,R2,LOOP',
      { F4: 2.5, F6: 1.5 }
    ),
    makeCase(
      'RAW chain',
      'ADDI R1,R0,#5\nADDI R2,R1,#3\nADDI R3,R2,#1'
    ),
    makeCase(
      'FP RAW/WAR/WAW renaming',
      'DIV.D F10,F0,F2\nADD.D F12,F10,F4\nMUL.D F10,F6,F8\nSUB.D F14,F10,F12',
      { F0: 8, F2: 2, F4: 3, F6: 4, F8: 5 }
    ),
    makeCase(
      'store then load same address',
      'S.D F0,0(R1)\nL.D F2,0(R1)',
      { R1: 64, F0: 3.5 },
      { 64: { kind: 'double', value: 1.25 } }
    ),
    makeCase(
      'load then store same address',
      'L.D F0,0(R1)\nS.D F4,0(R1)\nL.D F2,0(R1)',
      { R1: 64, F4: 9.25 },
      { 64: { kind: 'double', value: 2.5 } }
    ),
    makeCase(
      'independent memory addresses',
      'L.D F0,0(R1)\nL.D F2,0(R2)\nS.D F0,8(R1)\nS.D F2,8(R2)',
      { R1: 16, R2: 32 },
      { 16: { kind: 'double', value: 3.25 }, 32: { kind: 'double', value: 4.5 } }
    ),
    makeCase(
      'cache repeated access and eviction',
      'L.D F0,0(R1)\nL.D F2,8(R1)\nL.D F4,0(R2)\nL.D F6,0(R3)\nL.D F8,0(R1)',
      { R1: 0, R2: 16, R3: 32 },
      {},
      function (config) { config.cacheSize = 16; config.blockSize = 16; }
    ),
    makeCase(
      'loop exits on not-taken branch',
      'ADDI R1,R0,#0\nADDI R2,R0,#3\nLOOP:\nADDI R1,R1,#1\nBNE R1,R2,LOOP\nADDI R3,R0,#7'
    ),
    makeCase(
      'no-loop taken branch',
      'ADDI R1,R0,#5\nADDI R2,R0,#5\nBEQ R1,R2,TARGET\nADDI R3,R0,#99\nTARGET:\nADDI R4,R0,#7'
    ),
    makeCase(
      'CDB-ready results and register writes',
      'ADD.D F8,F0,F2\nMUL.D F10,F4,F6',
      { F0: 1.25, F2: 2.5, F4: 3, F6: 4 },
      {},
      function (config) { config.latencies['MUL.D'] = 1; }
    ),
    makeCase(
      'integer and FP loads/stores',
      'LD R2,0(R1)\nSD R2,8(R1)\nL.D F0,0(R3)\nS.D F0,8(R3)',
      { R1: 64, R3: 96 },
      { 64: { kind: 'int64', value: 12345 }, 96: { kind: 'double', value: 6.75 } }
    )
  ];

  cases.forEach((testCase) => {
    ['Tomasulo', 'Pipeline'].forEach((engineName) => {
      const name = testCase.name + ' (' + engineName + ' vs reference)';
      try {
        const EngineType = engineName === 'Tomasulo' ? Tomasulo : Pipeline;
        const fixture = createFixture(testCase, EngineType);
        const referenceFixture = createReferenceFixture(testCase);
        const reference = executeReference(
          referenceFixture.program,
          referenceFixture.config,
          referenceFixture.memory,
          testCase.registers
        );
        runEngineToEnd(fixture.engine);
        assertEquivalent(fixture.engine, reference, engineName);
        report(name, null);
      } catch (error) {
        report(name, error);
      }
    });
  });

  try {
    const conflict = createFixture(
      makeCase(
        'CDB conflict arbitration',
        'ADD.D F8,F0,F2\nMUL.D F10,F4,F6',
        { F0: 1, F2: 2, F4: 3, F6: 4 },
        {},
        function (config) { config.latencies['MUL.D'] = 1; }
      ),
      Tomasulo
    );
    runEngineToEnd(conflict.engine);
    if (!conflict.engine.dynamic.every((record) => record.write !== null)) throw new Error('A result did not write back.');
    const events = conflict.engine.history.reduce((all, cycle) => all.concat(cycle.logs), []);
    if (!events.some((event) => event.message.indexOf('CDB conflict: Add1 wins, Mult1 waits') !== -1)) {
      throw new Error('No CDB conflict was observed.');
    }
    report('CDB conflict oldest-first check', null);
  } catch (error) {
    report('CDB conflict oldest-first check', error);
  }

  output.textContent += '\nPhase 6 reference comparisons: ' + passed + ' passed, ' + failed + ' failed.\n';
}());
