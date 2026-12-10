# Phase 2 - Tomasulo Engine Without Branches

This phase implements dynamic scheduling for integer operations, FP operations, loads and stores. Branch handling is intentionally left for Phase 3.

The engine is in `js/tomasulo.js`. It never manipulates the DOM.

## Core Idea

Tomasulo scheduling separates:

- `issue`: register rename and put work into a station;
- `execute`: start and finish an arithmetic or address operation;
- `broadcast`: publish a result on the CDB;
- `commit-visible state`: write a register or memory through cache.

The station keeps the operands or producer tags needed for execution.

## Engine Fields

Important fields created by `reset()`:

- `cycle`: current simulation cycle;
- `pc`: next instruction to fetch;
- `queue`: instruction queue;
- `dynamic`: one timing-table record per issued instruction;
- `fpAdd`: FP ADD/SUB reservation stations;
- `fpMul`: FP MUL/DIV reservation stations;
- `intStations`: integer ADDI/SUBI and later branch stations;
- `loadBuffers`: load buffers;
- `storeBuffers`: store buffers;
- `registerR` / `registerF`: integer and FP values;
- `qiR` / `qiF`: producer tags for register renaming;
- `pendingFree`: stations scheduled for freeing at the end of the cycle.

## Stations and Buffers

Each station contains:

- `busy`: whether the slot is occupied;
- `op`: instruction opcode;
- `Vj` / `Vk`: ready operand values;
- `Qj` / `Qk`: producer tags for operands that are not ready;
- `address`: effective address;
- `remaining`: cycles left for the current operation;
- `state`: station lifecycle state;
- `issueCycle`, `execStart`, `execEnd`, `write`: timing fields.

Typical states include:

- `WAIT`: waiting for operands;
- `READY`: ready to execute;
- `EXEC`: arithmetic execution in progress;
- `MEM_READY`: effective address is known; waiting for memory ordering and access;
- `MEM`: cache access in progress;
- `DONE`: operation has finished;
- `DONE_WRITE`: CDB write-back completed.

For loads and stores, the effective address is calculated during issue when the base operand is ready. If the base is waiting on a producer, it is calculated as soon as that value is broadcast. Cache access latency is the only memory execution latency; there is no separate address-calculation cycle.

The instruction queue is bounded by the configured queue size and filled in source order. Issue always attempts its FIFO head and removes that entry only after a successful issue; fetched instructions refill the available slots. Branch predictions replace the younger queue tail with the predicted path; a misprediction rebuilds it from the resolved path.

## `step()`

`step()` advances exactly one cycle and follows this order:

1. CDB write-back;
2. start execution;
3. progress and finish operations;
4. resolve branches (empty in this phase);
5. fetch and issue;
6. free stations;
7. advance cache fills.

This order makes station reuse and CDB behavior predictable.

## `broadcastCDB()`

Finds stations that are in `DONE` state and not yet written. Stations are sorted by their dynamic instruction ID, meaning oldest program-order UID wins.

Only `cdbWidth` stations may broadcast. The engine logs CDB conflicts for waiting stations.

### `broadcastStation(station)`

For an arithmetic or load result:

1. write into the destination register only if `Qi[dest]` still equals this station's tag;
2. clear that `Qi` entry;
3. replace matching `Qj` and `Qk` tags in waiting stations with the broadcast value;
4. set the station's write cycle;
5. schedule the station for freeing at the end of the cycle.

The `Qi` check prevents an older instruction from overwriting a newer value.

### `updateWaitingStations(tag, value)`

This is the operand-forwarding mechanism. Every station and buffer is searched for a matching producer tag.

When a station has no remaining producer tags, it becomes `READY`.

## `startExecution()`

Arithmetic stations are processed oldest first. A station may start when:

- it is busy;
- it is in `READY`;
- `Qj` and `Qk` are empty;
- issue time and broadcast timing requirements are satisfied.

Currently each functional-unit group allows one pipelined unit in this phase. Later configuration or code can change that count.

### `startALU(station)`

Sets:

- state to `EXEC`;
- `execStart` to the current cycle;
- remaining cycles from `latencyFor(op)`.

### `latencyFor(op)`

Maps opcodes to configured latency values:

- `ADD.D` / `SUB.D`: FP add latency;
- `MUL.D` / `DIV.D`: FP multiply/divide latency;
- integer additions/subtractions: integer latency.io

An arithmetic result is only written after its execution latency completes.

## Address Calculations

Loads and stores separate effective-address calculation from cache access.

### `startAddressCalculations()`

For each load and store:

- the base register must be ready;
- effective address = base register value + offset;
- address latency is configured separately;
- only one load and one store address unit is modeled as starting per cycle.

The effective-address result is stored in `station.address`.

## Memory Operations

`startMemoryOperations()` starts load/store cache accesses after address calculation and memory ordering checks.

At most two memory operations may be in progress at once, and concurrent operations must access different cache blocks. A waiting operation starts when a slot becomes available.

The cache result supplies:

- hit/miss status;
- hit or miss latency;
- bytes for loads immediately on a hit.

If a miss fill is already in progress, the access returns a remaining fill wait.

### `progressAndFinish()`

This method:

- decrements arithmetic execution counters;
- moves arithmetic stations from `EXEC` to `DONE`;
- starts cache operations;
- decrements memory latency;
- produces load values;
- marks stores and loads complete;
- schedules completed stations for freeing.

## Address-Clash Rules

### `rangesOverlap(a, sizeA, b, sizeB)`

Checks whether two byte ranges overlap:

```text
[a, a + sizeA) and [b, b + sizeB)
```

This is used for RAW/WAR/WAW-style memory ordering.

Before a load or store is issued, its effective address is calculated if the base register is ready. A load waits in the issue queue while it overlaps an unfinished older store. A store waits while it overlaps an unfinished older load or store. Once clear, the instruction enters its buffer in that same cycle. A store with unavailable data may issue, but its cache access waits for the data operand.

## `executeALU(station)`

Performs the station's arithmetic operation. It supports:

- `ADD.D`, `SUB.D`, `MUL.D`, `DIV.D`;
- `ADDI`, `DADDI`, `DADDUI`;
- `SUBI`, `DSUBI`.

Integer and FP values remain in separate register arrays.

## Fetch and Issue

### `fetchAndIssue()`

This phase fetches at most one instruction per cycle into the configurable queue.

It then attempts to issue one instruction from the queue head.

If the queue is full or no suitable station/buffer is free, the instruction remains for the next cycle.

An instruction fetched in cycle `t` is therefore also eligible to issue in cycle `t`.

### `issue(ins)`

Chooses a reservation station or buffer by instruction type:

- FP add/sub: FP add station;
- FP mul/div: FP multiply station;
- integer add/sub: integer station;
- load: load buffer;
- store: store buffer.

It returns `false` if no slot exists.

Branches are rejected until Phase 3.

## Renaming

### `issueALU(station, ins)`

For FP arithmetic:

- destination is in `registerF`;
- both sources are FP registers;
- ready values are copied to `Vj`/`Vk`;
- unavailable values are converted to producer tags in `Qj`/`Qk`;
- destination `Qi` is set to this station name.

For integer arithmetic:

- source 0 is always hardwired to zero;
- destination 0 receives no CDB rename;
- immediate value is stored in `station.offset`.

### `bindFPSource` and `bindIntegerSource`

These methods check `qiF` or `qiR`:

- if no producer exists, copy the register value;
- if a producer exists, store its station tag.

This implements WAW/WAR handling through register renaming.

### `setQi(kind, index, tag)`

Records the newest producer for an integer or FP register.

## Load and Store Issue

### `issueLoad(station, ins)`

1. parse destination register;
2. parse effective-address operand;
3. copy the base register or store base producer tag;
4. rename the destination register.

Load results are broadcast through the load buffer itself.

### `issueStore(station, ins)`

1. parse source register;
2. parse effective-address operand;
3. record base-register readiness;
4. record store-data readiness;
5. wait for both address and data to become ready.

Unlike loads, stores do not rename a destination register.

## Station Freeing

### `freeStations()`

Stations marked in `pendingFree` are cleared at the end of the cycle. This satisfies the rule that a slot freed in cycle `t` cannot be reused until cycle `t + 1`.

Station clearing includes:

- `busy = false`;
- reset opcode and UID;
- clear operand tags and values;
- clear address and timing state.

## Termination

`isTerminated()` becomes true only when:

- PC is past the final instruction;
- instruction queue is empty;
- every reservation station and buffer is free.

`step()` throws an error if 200,000 cycles pass without termination.

## `snapshot()` and `getSnapshotRows()`

`snapshot()` collects values needed for GUI history:

- cycle;
- PC;
- integer and FP registers;
- register status tags;
- cache snapshot;
- memory snapshot;
- dynamic instruction records;
- queue;
- event log.

`getSnapshotRows()` returns station/buffer/queue values without exposing class internals to DOM code.

## Phase 2 Timing Convention

- Issue at cycle `t`.
- Earliest execution starts at `t + 1`.
- Execution consumes `L` cycles: cycle `s` through `s + L - 1`.
- CDB write occurs at cycle `s + L` or later.
- A station stays unavailable until its freeing phase is complete.

## Phase 2 Tests

The tests in `tests/phase2_tests.js` cover:

- RAW integer chains;
- FP RAW and WAW behavior;
- load followed by store to the same address;
- independent load addresses;
- cache hit/miss accounting;
- CDB conflict selection;
- WAR and WAW register behavior.
