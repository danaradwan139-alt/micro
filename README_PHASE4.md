# Phase 4 - Regular 5-Stage Pipeline

Phase 4 adds an in-order classic pipeline in `js/pipeline.js`.

The engine uses the same parser, memory and cache classes as the Tomasulo engine, but uses a separate schedule-based model.

## Pipeline Stages

Each dynamic instruction has a schedule containing:

- `IF`: instruction fetch cycle;
- `ID`: instruction decode cycle;
- `EX`: one or more execution cycles;
- `MEM`: memory stage cycle or cache-access cycles;
- `WB`: register write-back cycle;
- `stallCycles`: extra stall cycles shown by the timing table.

All integer and FP operations are in-order and single-issue.

## Cycle-Schedule Construction

`buildSchedule()` calculates the complete schedule using functional execution.

For every dynamic instruction:

1. determine IF;
2. determine ID;
3. determine EX start and EX length;
4. determine MEM start and cache latency;
5. determine WB;
6. execute or record the instruction's functional result;
7. update PC and branch predictor state.

This computation uses actual register values rather than reservation stations.

## IF Scheduling

An instruction's fetch cycle is at least:

```text
max(redirectCycle, previousInstruction.ID + 1)
```

For a mispredicted branch, `redirectCycle` is the branch EX end plus 1.

A correctly predicted branch has no penalty.

## ID Scheduling

Decode follows fetch:

```text
ID = max(IF + 1, previousInstruction.EX start)
```

This is represented in the dynamic record and in stall calculations.

## EX Scheduling

With forwarding:

```text
EX start = max(ID + 1, sourceAvailability + 1)
```

The availability values represent the end of the producer's forwarded stage.

ALU and FP results are available at the end of EX.

Load results are available at the end of MEM.

Store data is also required by MEM start, so source availability is included in store scheduling.

EX length is:

- ADD.D/SUB.D: configured FP add/sub latency;
- MUL.D/DIV.D: configured FP multiply/divide latency;
- ADDI/SUBI and aliases: configured integer latency;
- loads/stores: configured LOAD or STORE effective-address latency;
- branches: configured branch latency.

All FP operations, including division, are pipelined. A new FP operation can enter EX every cycle unless forwarding or structural scheduling prevents it.

## MEM Scheduling

Non-memory instructions use one MEM cycle.

Loads and stores use the cache. Their effective addresses are compared against older, incomplete memory instructions using the course's exact-address dependency rules; independent addresses may overlap.

Cache latency is:

- hit: `hitLatency`;
- miss: `hitLatency + missPenalty`.

The MEM cycle array repeats for the complete cache latency.

Memory dependency waits are:

```text
LOAD: wait only for an older STORE at the same effective address
STORE: wait for an older LOAD or STORE at the same effective address
```

## WB Scheduling

WB cannot precede the previous instruction's WB:

```text
WB = max(MEM end + 1, previousInstructionWB)
```

The scheduler retains each result until its program-order WB. In `detect` mode, multiple writers may share a cycle and are applied in program order while a structural hazard is reported. In `stall` mode, the write port and repeated destinations are separated into distinct cycles.

```text
stall mode: WB > previousWriteToDestination
```

This keeps WAW results architecturally ordered without disabling pipelined FP execution.

R0 is never written.

## Forwarding

The schedule engine tracks:

- integer register availability;
- FP register availability;
- load/memory availability;
- store data availability.

ALU and FP values are considered available immediately after their EX end.

Load values are considered available only after the load's MEM end.

Branches use integer-source availability and execute after both operands are available.

## Store and Load Memory

Load/store effective addresses are calculated as:

```text
baseRegister + offset
```

The address is aligned and checked against memory bounds.

Loads read from the cache. Stores write to the cache using write-back/write-allocate policy.

Because the memory port is in-order, store and load scheduling does not overlap.

## Branches

The pipeline uses the same 2-bit shared predictor as Tomasulo:

- initial state: `11` (strongly taken);
- 10/11 predicts taken;
- 00/01 predicts not taken;
- taken increments the counter;
- not taken decrements the counter.

Branch outcome is resolved during functional schedule construction.

Correct prediction adds no penalty.

Incorrect prediction sets the next correct instruction's IF after the branch EX end.

Wrong-path instructions are omitted from the pipeline schedule.

## `step()` Execution

`step()` increments the cycle number and applies scheduled actions:

- ALU/FP WB writes register values;
- load WB writes its loaded value;
- store MEM start performs cache write;
- load MEM start performs cache read;
- cache fill counters advance every cycle.

This means the timing table and register/cache state reveal in sync as the engine steps.

`runToEnd()` repeatedly calls `step()` until the schedule's final WB cycle.

## Snapshots

`snapshot()` exposes:

- cycle;
- integer register file;
- FP register file;
- dynamic timing records;
- cache state;
- memory state;
- predictor state;
- branch misprediction count;
- flush count;
- event log.

## Stall Recording

The schedule records cycles that belong to:

- ID waiting for IF/previous instructions;
- EX waiting for source forwarding;
- memory-port ordering;
- write-port or WAW ordering.

The timing table can mark these as `S` or `stall`.

## Pipeline Tests

The browser suite verifies:

- integer RAW forwarding;
- FP forwarding and pipelined division;
- load forwarding;
- store followed by load;
- branch PC correction;
- taken/not-taken loops;
- WAW write-port ordering;
- cache hit/miss accounting.
