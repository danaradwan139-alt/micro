/* Assembly parser: comments, labels and operand extraction only; no DOM access. */
class ParseError extends Error {
  constructor(message, line) {
    super('Line ' + line + ': ' + message);
    this.line = line;
  }
}

class AssemblyParser {
  parse(text) {
    const instructions = [];
    const labels = {};
    const rawLines = String(text || '').replace(/\r/g, '').split('\n');
    for (let i = 0; i < rawLines.length; i++) {
      let line = rawLines[i].replace(/\/\/.*$/g, '').replace(/;.*$/g, '').trim();
      if (!line) continue;
      const lineNumber = i + 1;
      if (line.includes(':')) {
        const colon = line.indexOf(':');
        const label = line.slice(0, colon).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label)) {
          throw new ParseError('Invalid label name "' + label + '".', lineNumber);
        }
        const key = label.toUpperCase();
        if (Object.prototype.hasOwnProperty.call(labels, key)) {
          throw new ParseError('Duplicate label "' + label + '".', lineNumber);
        }
        labels[key] = instructions.length;
        line = line.slice(colon + 1).trim();
        if (!line) continue;
      }

      const m = /^([A-Za-z][A-Za-z0-9.]*)\s*(.*)$/.exec(line);
      if (!m) throw new ParseError('Invalid instruction syntax.', lineNumber);
      const op = m[1].toUpperCase();
      let operandText = m[2].trim();
      const parts = operandText ? operandText.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const instruction = { pc: instructions.length, op: op, args: parts, text: line, line: lineNumber };
      instructions.push(instruction);
    }

    const supported = {
      'ADD.D': 3, 'SUB.D': 3, 'MUL.D': 3, 'DIV.D': 3,
      'ADDI': 3, 'DADDI': 3, 'DADDUI': 3, 'SUBI': 3, 'DSUBI': 3,
      'LW': 2, 'LD': 2, 'L.D': 2, 'L.S': 2,
      'SW': 2, 'SD': 2, 'S.D': 2, 'S.S': 2,
      'BEQ': 3, 'BNE': 3
    };
    instructions.forEach((ins) => {
      if (!supported[ins.op]) throw new ParseError('Unsupported instruction "' + ins.op + '".', ins.line);
      if (ins.args.length !== supported[ins.op]) {
        throw new ParseError('Instruction "' + ins.op + '" expects ' + supported[ins.op] + ' operands.', ins.line);
      }
      ins.args = ins.args.map((arg) => arg.trim());
    });

    instructions.forEach((ins) => {
      if (ins.op === 'BEQ' || ins.op === 'BNE') {
        const label = ins.args[2].toUpperCase();
        if (!Object.prototype.hasOwnProperty.call(labels, label)) {
          throw new ParseError('Unknown branch label "' + ins.args[2] + '".', ins.line);
        }
        ins.target = labels[label];
      }
    });
    return { instructions: instructions, labels: labels };
  }

  validateOperands(instructions) {
    instructions.forEach((ins) => {
      const fpOps = ['ADD.D', 'SUB.D', 'MUL.D', 'DIV.D', 'L.D', 'L.S', 'S.D', 'S.S'];
      ins.args.forEach((arg, index) => {
        if (fpOps.indexOf(ins.op) !== -1) {
          // Floating register and address operands are checked by format-specific rules below.
        }
        if ((ins.op === 'LW' || ins.op === 'LD' || ins.op === 'SW' || ins.op === 'SD' ||
             ins.op === 'L.D' || ins.op === 'L.S' || ins.op === 'S.D' || ins.op === 'S.S') && index === 1) {
          if (!/^[+\-]?\d*\s*\(\s*[RF]\d+\s*\)$/i.test(arg) && !/^#?[+\-]?\d+\s*\(\s*[RF]\d+\s*\)$/i.test(arg)) {
            throw new ParseError('Invalid memory operand "' + arg + '".', ins.line);
          }
        }
      });
    });
  }

  parseAddress(text) {
    const m = /^\s*(.*?)\(\s*([RrFf])(\d+)\s*\)\s*$/.exec(text);
    if (!m) throw new Error('Invalid address operand "' + text + '".');
    let immText = m[1].trim();
    if (immText === '') immText = '0';
    if (immText.charAt(0) === '#') immText = immText.slice(1);
    if (!/^[-+]?\d+$/.test(immText)) throw new Error('Invalid offset "' + m[1] + '".');
    return { offset: parseInt(immText, 10), base: m[2].toUpperCase() + parseInt(m[3], 10) };
  }

  parseRegister(text, kind) {
    const m = /^\s*([RF])(\d+)\s*$/i.exec(text);
    if (!m) throw new Error('Invalid register "' + text + '".');
    if (m[1].toUpperCase() !== kind) throw new Error('Expected ' + kind + ' register, got "' + text + '".');
    const number = parseInt(m[2], 10);
    if (number < 0 || number > 31) throw new Error('Register index out of range: "' + text + '".');
    return number;
  }

  parseImmediate(text) {
    let value = text.trim();
    if (value.charAt(0) === '#') value = value.slice(1);
    if (!/^[-+]?\d+$/.test(value)) throw new Error('Invalid immediate "' + text + '".');
    return parseInt(value, 10);
  }
}
