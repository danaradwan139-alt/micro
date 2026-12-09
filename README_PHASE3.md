# Phase 3 - Tomasulo Branches and 2-Bit Prediction

Phase 3 extends `Tomasulo` with integer branch instructions, dynamic branch prediction, misprediction recovery and flushes.

No branch behavior belongs in `gui.js`; the engine owns the predictor, PC and wrong-path state.

## Supported Branch Instructions

The parser supports:

- `BEQ Rs,Rt,LABEL`
- `BNE Rs,Rt,LABEL`

Labels are resolved to instruction PCs while parsing.

Branches use integer registers only and use the INT reservation-station group.

## Predictor State

The engine stores a 2-bit saturating counter in `predictorBits`.

The initial state is:

```text
11 = strongly taken
numeric value 3
```

Prediction:

- state 10 or 11 (`2` or `3`) predicts taken;
- state 00 or 01 (`0` or `1`) predicts not taken.

Updates:

- taken: increment, with maximum 3;
- not taken: decrement, with minimum 0.

The same predictor is a shared scalar counter in this project, so no PHT is used.

## Fetch Prediction

When `fetchAndIssue()` fetches a branch:

1. it reads the current predictor state;
2. if the branch is predicted taken, the next PC becomes the branch target;
3. otherwise, the next PC becomes `branch PC + 1`;
4. the prediction is copied into the dynamic station record.

The PC is fetched in the same cycle; the branch can issue from the queue in that same cycle.

## Branch Station Fields

Branch stations use the existing INT station structure with extra fields:

- `predictedTaken`: prediction made at fetch;
- `target`: parsed branch label target;
- `pc`: static branch PC;
- `fetchOrder`: fetch sequence number;
- `resolved`: whether resolution is complete;
- `branchTaken`: actual branch outcome.

The branch station has no destination register.

## `issueBranch(station, ins)`

This method:

- parses both integer source registers;
- copies ready values into `Vj` and `Vk`;
- stores producer tags in `Qj` and `Qk` if operands are not ready;
- sets the station to `READY` once both sources are available.

A branch is not complete until execution finishes and resolution occurs.

## Branch Execution

Branch execution is handled by the INT functional-unit group with the configured `BRANCH` latency.

`executeALU(station)` evaluates:

- `BEQ`: `Vj === Vk`;
- `BNE`: `Vj !== Vk`.

The result is stored in `station.branchTaken`.

The timing convention remains:

- issue in cycle `t`;
- earliest execution in cycle `t + 1`;
- branch finishes after its configured execution latency;
- resolution occurs after the finish/progress phase.

## `resolveBranches()`

Finished branches are inspected oldest by dynamic UID.

A branch can resolve only if no older unresolved branch exists.

Resolution:

1. marks the branch as resolved;
2. updates the 2-bit predictor;
3. compares predicted outcome with actual outcome;
4. logs the prediction and actual result;
5. schedules the branch station for end-of-cycle freeing.

Resolving an older branch unlocks execution and CDB behavior for correct-path instructions.

## CDB and Wrong-Path Rules

Instructions younger than an unresolved older branch may issue and execute, but they cannot commit:

- no CDB broadcast;
- no destination-register write;
- no cache write;
- no store memory write.

The engine implements this with `hasOlderUnresolvedBranch(uid)`.

The CDB candidate and memory-start code check this rule. Loads and stores wait instead of raising illegal-address errors while blocked behind an unresolved branch.

## Address Safety on Wrong Paths

Effective-address calculation may run for a wrong-path load or store.

However, `checkAddress()` is only called when a memory access is actually allowed to start. It is therefore not called for a wrong-path instruction blocked by an older unresolved branch.

This prevents speculative wrong-path operations from crashing the simulator.

## Misprediction Recovery

If predicted and actual outcomes differ, `resolveBranches()` calls `flushYounger(branch)`.

### `flushYounger(branch)`

The flush:

1. marks every dynamic instruction with UID greater than the branch as flushed;
2. clears every reservation station and buffer with a greater UID;
3. removes wrong-path entries from the instruction queue;
4. rebuilds both `Qi` register-status tables;
5. sets the PC to the actual correct next PC.

If the branch was taken, the correct PC is the target.

If it was not taken, the correct PC is `branch PC + 1`.

The flush occurs in the branch-resolution phase. Fetch and issue are skipped for the remainder of that cycle.

This follows the requirement that fetch resumes next cycle at the correct PC.

## `rebuildQi()`

After a flush or a successful older-branch resolution, the engine rebuilds:

- `qiR` for integer registers;
- `qiF` for FP registers.

The rebuild scans surviving stations and buffers in UID/program order.

For each destination still held by a surviving instruction, the latest surviving writer wins.

R0 is never entered in the rename table because R0 is hardwired to zero.

The rebuild prevents a flushed instruction's producer tag from remaining in a register status table.

## Predictor and Branch Counters

When a branch resolves:

- taken increments the predictor;
- not taken decrements the predictor;
- neither update leaves the counter outside 0 through 3.

The engine tracks:

- `predictorBits`: current 2-bit state;
- `branchMispredictions`: total incorrect predictions;
- `flushes`: total flush operations.

## Dynamic Instruction Records

Branch and loop instructions are included in `dynamic` with fields:

- `uid`: dynamic issue order;
- `pc`: static instruction PC;
- `iteration`: loop-visit count;
- `issue`, `execStart`, `execEnd`, `write`;
- `flushed`;
- `note`.

The branch record note shows:

- predicted outcome;
- resolved outcome;
- misprediction and flush status.

## Loop Termination

For a loop:

- taken iterations continue toward the branch target;
- the final not-taken iteration updates the PC to `branch PC + 1`;
- the engine fetches the instruction after the loop;
- termination occurs only after the PC is past the program and all structures are empty.

## Address Clash and Branch Ordering

Store buffers also check for an older unresolved branch.

A store cannot start memory access until older unresolved branches have resolved.

This prevents speculative wrong-path writes from reaching cache or memory.

## Phase 3 Tests

The browser test file `tests/phase3_tests.js` checks:

- a loop that is taken several times and not taken on exit;
- a no-loop taken branch;
- a not-taken branch misprediction and recovery;
- predictor values remaining inside the 2-bit range.
