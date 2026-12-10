# Tomasulo and Regular Pipeline Simulator

A browser-based simulator for the CSEN 702 Microprocessors course. It demonstrates Tomasulo dynamic scheduling and a classic in-order five-stage pipeline using plain HTML, CSS and JavaScript.

## Run the App

No installation, server, build step, npm or internet connection is required.

1. Open the project folder in File Explorer.
2. Double-click `index.html`.
3. Use the program editor or **Load file** to choose a sample from `samples/`.
4. Configure register and memory preloads as needed.
5. Select Tomasulo or Regular Pipeline, then press **Assemble/Reset**.
6. Use **Step**, **Back**, **Run N cycles**, **Play**, or **Run to end**.

The app uses ordinary script tags and works from a `file://` URL.

## Run the Tests

Open `tests/tests.html` directly in a browser. It runs the Phase 1-4 focused tests and a Phase 6 end-to-end suite. The end-to-end suite runs selected programs through a simple sequential interpreter, Tomasulo and Pipeline, then compares all integer registers, all FP registers and every byte of memory.

No test dependencies are required. Results are shown in the page.

## Project Structure

```text
index.html
style.css
js/
  config.js
  parser.js
  memory.js
  cache.js
  tomasulo.js
  pipeline.js
  gui.js
samples/
tests/
README.md
README_PHASE1.md ... README_PHASE6.md
```

- `config.js` contains defaults and input validation.
- `parser.js` parses assembly and resolves labels.
- `memory.js` implements byte-addressable memory.
- `cache.js` implements the data cache.
- `tomasulo.js` contains Tomasulo structures and cycle progression.
- `pipeline.js` builds and executes a regular pipeline schedule.
- `gui.js` is the only file that accesses the DOM.

Phase-specific guides describe each implementation in more detail.

## Instruction Format

One instruction per line. Opcodes and registers are case-insensitive. Comments begin with `//` or `;`. Labels can be alone or precede an instruction.

Examples:

```text
ADDI R1, R0, #8
L.D F0, 0(R1)
LOOP:
BNE R1, R2, LOOP
```

Supported instructions:

- FP double arithmetic: `ADD.D`, `SUB.D`, `MUL.D`, `DIV.D`
- Integer immediate: `ADDI`, `SUBI`; aliases `DADDI`, `DADDUI`, `DSUBI`
- Loads: `LW`, `LD`, `L.D`, `L.S`
- Stores: `SW`, `SD`, `S.D`, `S.S`
- Branches: `BEQ`, `BNE`

`R0` is hardwired to zero. Integer and FP registers are separate files, `R0-R31` and `F0-F31`.

## Configuration and Preloading

The configuration form controls instruction latencies, station/buffer sizes, instruction-queue capacity, cache geometry, memory size and the reproducible random-memory seed. In Tomasulo mode, the bounded instruction queue starts in source order, issues FIFO and refills as entries issue.

Preload syntax:

```text
R1 = 16
F4 = 2.5
MEM[64] = 3.5
MEM[72] = 123
```

Register values are numeric. A memory value containing a decimal point is written as an 8-byte double; an integer-form value is written as a signed 8-byte integer. Loads/stores must be aligned to their access size and remain within memory bounds.

Random memory is initialized with doubles in `[1, 10)` at each 8-byte address. The same seed recreates the same initial byte contents.

## Timing Convention

### Tomasulo

- An instruction can issue in the cycle it is fetched.
- Load/store effective addresses are calculated in the issue cycle; cache access begins in the following cycle.
- For loads and stores, execution latency is the cache hit latency or miss latency (`hitLatency + missPenalty`), with no separate address-calculation cycle.
- Other instructions begin execution no earlier than the cycle after issue.
- Latency `L` occupies cycles `s` through `s + L - 1`.
- A completed result broadcasts on the CDB no earlier than the next cycle.
- Dependents can start the cycle after receiving a broadcast.
- Freed stations become available on the following cycle.

Functional-unit groups can start one instruction per cycle, and all are pipelined. CDB width defaults to one. Simultaneous results are arbitrated in oldest dynamic program order; younger requests wait and retry.

### Regular Pipeline

Pipeline schedule is built in program order:

- IF follows the prior instruction's ID and any branch redirect.
- ID follows IF and prior instruction scheduling.
- EX starts after ID and required forwarded source values.
- EX occupies the configured operation latency.
- Loads and stores use the cache; memory waits follow the configured address-dependency rules.
- Architectural writeback follows program order. The configured write-port policy either reports same-cycle conflicts or stalls them.

FP operations, including `DIV.D`, are pipelined. The timing grid reveals completed cycles as the user steps.

## Cache Addressing and Policy

Memory and cache use **byte addresses**. For a cache block size `B`:

```text
blockNumber = floor(address / B)
offset      = address % B
tag         = blockNumber
```

The cache is data-only, fully associative and initially empty. The block number is the tag because any block can occupy any line. LRU chooses a victim when all lines are occupied.

On a hit, access latency is `hitLatency`. On a miss, latency is `hitLatency + missPenalty`. The complete block is allocated on a write miss (write-allocate). Stores update cache data and mark the line dirty (write-back). Dirty lines are written to memory on eviction or final flush; eviction write-back adds no simulated cycles.

The memory panel marks rows covered by dirty cache lines so the user can distinguish stale backing memory bytes from the current cached copy.

## Tomasulo CDB and Register Renaming

Every arithmetic instruction uses a reservation station. `Qi` records the newest producer tag for each destination register. Source operands either hold a value (`Vj`/`Vk`) or producer tag (`Qj`/`Qk`). This removes register-name WAR and WAW dependencies.

At CDB write-back:

1. completed requests are ordered by oldest dynamic instruction;
2. up to CDB width are broadcast;
3. waiting station tags are replaced with the broadcast value;
4. the register file is written only if `Qi` still matches that producer.

The Qi condition prevents an older operation from overwriting a newer writer.

## Branch Prediction and Flushes

Both engines use one shared 2-bit saturating predictor, initialized strongly taken (`11`). States `10` and `11` predict taken; states `00` and `01` predict not taken. A taken result increments the state; not taken decrements it, saturating at the ends.

The Dashboard shows the current counter and prediction, plus the outcome and accuracy of the most recently resolved branch.

The Registers view distinguishes register names from their stored values and shows Qi/pending status in Tomasulo mode. Values can be edited before cycle 1; R0 is fixed at zero, and editing is locked after execution begins. The Cache & Memory view shows exactly two Tomasulo memory-operation slots, expandable byte-level details for each displayed double, and cache block/line state. Dirty-cache details distinguish effective bytes from the older main-memory bytes.

On reset, the first ten doubles are initialized at byte addresses `0, 8, …, 72` to `4, 2, 3, 6, 5, 10, 7, 8, 9, 9`; remaining memory uses the configured deterministic seed.

Tomasulo permits younger instructions to issue and execute behind an unresolved branch, but prevents them from broadcasting or accessing memory. If prediction is wrong, all younger instructions and station entries are flushed, the register-status tables are rebuilt from surviving operations, and fetch restarts at the correct PC in the following cycle.

The regular pipeline is in-order and resolves the branch in its functional schedule. A correct prediction has no penalty; after a misprediction, the next correct instruction fetches after the branch's EX end. Wrong-path pipeline instructions are not displayed.

## Memory Address Clashes

The Regular Pipeline applies the course's exact-address rules using each instruction's numeric effective address (`base + offset`). A load waits only for older, incomplete stores at that same address; older loads do not block it. A store waits for older, incomplete loads or stores at that same address. Different effective addresses do not create a memory dependency, and a waiting operation can proceed once the conflicting operation completes.

Tomasulo uses its separate byte-range memory-ordering checks:

Memory dependencies are checked using half-open byte ranges:

```text
[address, address + size)
```

A load waits for older stores with unknown addresses and for overlapping older stores that have not completed. A store waits for ready data, all older memory addresses, and any overlapping older operation still in progress. This avoids RAW, WAR and WAW memory hazards.

Stores are blocked behind older unresolved branches so a wrong-path store cannot update the cache.

## Samples and Expected Results

Preload values in the GUI using the comments in each source file.

| Sample                        | Demonstration                                               | Expected result                                                                    |
| ----------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `01_loop.txt`                 | Four-iteration FP load/multiply/add/store loop              | `R1 = 32`; four values at addresses 0-24 updated                                   |
| `02_renaming_raw_war_waw.txt` | FP RAW, WAR and WAW interactions with different latencies   | `F10 = 20`, `F12 = 7`, `F14 = 13`                                                  |
| `03_store_then_load.txt`      | Store followed by load at the same address                  | `F2 = 3.5`                                                                         |
| `04_load_then_store.txt`      | Load, overlapping store, then load                          | final `F2 = 9.25`                                                                  |
| `05_independent_memory.txt`   | Independent loads/stores at different addresses             | no memory dependence between address ranges                                        |
| `06_cache_accesses.txt`       | Repeated block hits plus distinct-block misses and eviction | hit/miss counters change; use a 16-byte cache/block to make eviction immediate     |
| `07_branch_loop.txt`          | Taken loop branches then a not-taken exit                   | `R1 = 3`, `R3 = 7`                                                                 |
| `08_cdb_conflict.txt`         | FP operations competing for the CDB                         | set `MUL.D` latency to 1 to align completion with the `ADD.D`; oldest request wins |
| `09_no_loop_branch.txt`       | Taken branch skips fall-through instruction                 | `R3 = 0`, `R4 = 7`                                                                 |

## Validation Cases

The end-to-end browser tests cover:

- integer RAW chains;
- FP RAW/WAR/WAW interactions;
- store/load overlap in both program orders;
- independent memory addresses;
- cache repeated access and eviction;
- taken loops and non-loop branches;
- concurrent CDB completion and oldest-first selection;
- integer and FP memory operations.

For each end-to-end case, the interpreter executes sequentially without cache timing. Both simulator modes must match its final integer registers, FP registers and memory bytes.
