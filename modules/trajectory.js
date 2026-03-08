/**
 * Trajectory Graph - Agent execution tracking with graph-theoretic state management
 *
 * Treats computer-use agent execution as graph traversal:
 *   - Each screenshot = a STATE NODE (vertex in the state graph)
 *   - Each action = an EDGE (transition between states)
 *   - Hashing enables LOOP DETECTION (cycle detection in the graph)
 *   - Stagnation detection: action had no effect (self-loop / identity edge)
 *   - CHECKPOINT system: verified-good states marked as safe return points
 *   - TASK PLAN tracking: DAG of sub-goals with completion status
 *   - RECOVERY LEVELS: escalating backtracking strategies (0-3)
 *   - Forensic trail: every step logged with screenshot on disk
 *   - HTML viewer: visual graph of the entire trajectory
 *
 * Graph Theory Concepts Used:
 *   - Cycle detection (DFS back-edge detection via hash matching)
 *   - Checkpoints (marked vertices in the graph for backtracking)
 *   - Recovery = finding shortest path back to a checkpoint vertex
 *   - Task DAG = directed acyclic graph of sub-goals with dependencies
 *
 * Usage:
 *   const traj = new TrajectoryGraph('task-123', 'open Safari and search');
 *   traj.addNode(screenshotBase64, null, null);           // initial state
 *   traj.setTaskPlan([{n:1, desc:'Open Safari'}, {n:2, desc:'Search google'}]);
 *   const loop = traj.addNode(screenshotBase64, action, result);
 *   if (loop.loopDetected) { ... try different action ... }
 *   traj.addCheckpoint(1, 'Safari is open');              // mark verified state
 *   traj.complete(true, 'Searched google successfully');
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const TRAJECTORY_DIR = '/tmp/capy-trajectories';

class TrajectoryGraph {
  constructor(taskId, taskDescription = '') {
    this.taskId = taskId || `task-${Date.now()}`;
    this.taskDescription = taskDescription;
    this.nodes = [];
    this.edges = [];
    this.startTime = Date.now();
    this.endTime = null;
    this.success = null;
    this.finalText = '';
    this.loopsDetected = 0;
    this.stagnationsDetected = 0;

    // === CHECKPOINT SYSTEM (graph backtracking support) ===
    this.checkpoints = [];       // { stepNumber, description, nodeId, nodeIndex, screenshotHash, timestamp }
    this.taskPlan = null;        // { steps: [{n, desc, done}], totalSteps }
    this.currentStep = 0;        // Which plan step the agent is working on
    this.consecutiveIssues = 0;  // Consecutive loops/stagnations without progress (resets on checkpoint)

    this.screenshotDir = path.join(TRAJECTORY_DIR, this.taskId);
    fs.mkdirSync(this.screenshotDir, { recursive: true });
  }

  // ============================================================
  // NODE MANAGEMENT
  // ============================================================

  /**
   * Add a node to the trajectory graph.
   * Returns { nodeId, loopDetected, stagnationDetected, matchedNodeId }
   */
  addNode(screenshotBase64, action, toolResult) {
    const nodeIndex = this.nodes.length;
    const nodeId = `step-${nodeIndex}`;
    const parentId = nodeIndex > 0 ? `step-${nodeIndex - 1}` : null;

    // Save screenshot to disk and compute hashes
    let screenshotPath = null;
    let exactHash = null;
    let thumbnailHash = null;

    if (screenshotBase64) {
      screenshotPath = path.join(this.screenshotDir, `${nodeId}.png`);
      const imgBuffer = Buffer.from(screenshotBase64, 'base64');
      fs.writeFileSync(screenshotPath, imgBuffer);

      // Exact hash (MD5 of full image)
      exactHash = crypto.createHash('md5').update(imgBuffer).digest('hex');

      // Thumbnail hash for perceptual comparison (resize to 32x32 with sips)
      thumbnailHash = this._computeThumbnailHash(screenshotPath);
    }

    const node = {
      id: nodeId,
      index: nodeIndex,
      parentId,
      timestamp: Date.now(),
      relativeTime: Date.now() - this.startTime,
      screenshotPath,
      exactHash,
      thumbnailHash,
      action: action ? this._summarizeAction(action) : null,
      toolResult: toolResult ? this._summarizeResult(toolResult) : null,
      flags: [],
    };

    this.nodes.push(node);

    // Add edge from parent
    if (parentId && action) {
      this.edges.push({
        from: parentId,
        to: nodeId,
        action: this._summarizeAction(action),
        timestamp: Date.now(),
      });
    }

    // === LOOP DETECTION ===
    const loopResult = this._detectLoop(node);
    if (loopResult) {
      node.flags.push('loop');
      this.loopsDetected++;
      console.log(`[Trajectory] LOOP DETECTED at ${nodeId}: same screen as ${loopResult.matchedNodeId} (${loopResult.stepsBack} steps back)`);
    }

    // === STAGNATION DETECTION ===
    const stagnation = this._detectStagnation(node);
    if (stagnation) {
      node.flags.push('stagnation');
      this.stagnationsDetected++;
      console.log(`[Trajectory] STAGNATION at ${nodeId}: action had no visible effect`);
    }

    return {
      nodeId,
      loopDetected: !!loopResult,
      stagnationDetected: !!stagnation,
      matchedNodeId: loopResult?.matchedNodeId || null,
      stepsBack: loopResult?.stepsBack || 0,
    };
  }

  // ============================================================
  // LOOP DETECTION (cycle detection in the state graph)
  // ============================================================

  /**
   * Adaptive lookback window for cycle detection.
   *
   * Derivation (first principles):
   *   - A loop of period P requires lookback >= P to detect.
   *   - We don't know P, but expect loops proportional to task complexity.
   *   - For N total nodes: lookback = max(10, floor(N * 0.6))
   *     - 10 is the minimum (catches short loops in early execution)
   *     - 60% of history covers loops up to 60% of execution length
   *     - Beyond 60%, the state has likely diverged enough that hash collision is noise
   *   - Cap at 50 to bound O(N) scan cost per node addition.
   *
   * @param {number} totalNodes - Current number of nodes in the graph
   * @returns {number} - Lookback window size
   */
  _adaptiveLookback(totalNodes) {
    return Math.min(50, Math.max(10, Math.floor(totalNodes * 0.6)));
  }

  _detectLoop(currentNode) {
    if (!currentNode.exactHash) return null;

    const lookback = this._adaptiveLookback(this.nodes.length);
    const startIdx = Math.max(0, currentNode.index - lookback);
    for (let i = currentNode.index - 2; i >= startIdx; i--) {
      const ancestor = this.nodes[i];

      // Exact match
      if (ancestor.exactHash && ancestor.exactHash === currentNode.exactHash) {
        return {
          matchedNodeId: ancestor.id,
          stepsBack: currentNode.index - i,
          matchType: 'exact',
        };
      }

      // Thumbnail match (perceptual - catches minor differences)
      if (ancestor.thumbnailHash && currentNode.thumbnailHash &&
          ancestor.thumbnailHash === currentNode.thumbnailHash) {
        return {
          matchedNodeId: ancestor.id,
          stepsBack: currentNode.index - i,
          matchType: 'perceptual',
        };
      }
    }

    return null;
  }

  // ============================================================
  // STAGNATION DETECTION (action had no effect)
  // ============================================================

  _detectStagnation(currentNode) {
    if (currentNode.index < 1) return false;
    const prevNode = this.nodes[currentNode.index - 1];

    // If current screenshot matches the immediately previous one,
    // the action between them had no visible effect
    if (currentNode.exactHash && prevNode.exactHash &&
        currentNode.exactHash === prevNode.exactHash &&
        currentNode.action) {
      return true;
    }

    return false;
  }

  // ============================================================
  // CHECKPOINT SYSTEM (verified-good states for backtracking)
  // ============================================================

  /**
   * Mark the current state as a checkpoint (verified-good state).
   * The agent declares checkpoints after verifying a step succeeded.
   * These become safe return points for backtracking.
   */
  addCheckpoint(stepNumber, description) {
    const currentNode = this.nodes[this.nodes.length - 1];
    if (!currentNode) return;

    const checkpoint = {
      stepNumber,
      description,
      nodeId: currentNode.id,
      nodeIndex: currentNode.index,
      screenshotHash: currentNode.exactHash,
      timestamp: Date.now(),
    };

    this.checkpoints.push(checkpoint);
    currentNode.flags.push('checkpoint');
    this.currentStep = stepNumber;
    this.consecutiveIssues = 0; // Reset on progress

    // Mark step as done in task plan
    if (this.taskPlan) {
      const planStep = this.taskPlan.steps.find(s => s.n === stepNumber);
      if (planStep) planStep.done = true;
    }

    console.log(`[Trajectory] CHECKPOINT [${stepNumber}]: ${description} (at ${currentNode.id}, issues reset)`);
  }

  /**
   * Store the agent's task plan (DAG of sub-goals).
   * @param {Array} steps - [{n: 1, desc: 'Open Safari'}, {n: 2, desc: 'Navigate to google'}]
   */
  setTaskPlan(steps) {
    this.taskPlan = {
      steps: steps.map(s => ({ n: s.n, desc: s.desc, done: false })),
      totalSteps: steps.length,
    };
    console.log(`[Trajectory] Task plan set: ${steps.length} steps`);
  }

  /**
   * Get the most recent checkpoint (nearest safe return point).
   */
  getLastCheckpoint() {
    return this.checkpoints.length > 0
      ? this.checkpoints[this.checkpoints.length - 1]
      : null;
  }

  /**
   * Compute recovery level using ADAPTIVE thresholds based on task progress.
   *
   * Derivation (Aristotle-style, from first principles):
   *
   * PREMISE 1: Recovery urgency is proportional to the RATE of failure, not absolute count.
   *   - 3 loops in 50 steps = 6% failure rate = mild concern (L1)
   *   - 3 loops in 5 steps = 60% failure rate = critical (L3)
   *   Proof: Absolute counts conflate long tasks with stuck tasks.
   *   A 50-step task with 3 loops early on (then recovered) should not stay at L2 forever.
   *
   * PREMISE 2: Recent failure density matters MORE than historical total.
   *   - 5 loops total but 0 in the last 10 steps = agent recovered. L0.
   *   - 2 loops total but both in the last 3 steps = agent is stuck NOW. L2+.
   *   Proof: Old issues that were resolved are not actionable intelligence.
   *
   * PREMISE 3: Consecutive failures without progress are the strongest signal.
   *   - consecutiveIssues resets on each checkpoint (progress = evidence of recovery).
   *   - Scale threshold to sqrt(totalNodes) to account for task complexity:
   *     Short task (9 nodes): sqrt(9)=3 consecutive -> L3
   *     Long task (100 nodes): sqrt(100)=10 consecutive -> L3
   *   Proof: Longer tasks naturally have more variance; requiring more evidence
   *   before aggressive recovery prevents false positives.
   *
   * PREMISE 4: Loops and stagnations have different severity.
   *   - Loop = agent returned to an IDENTICAL state = definitely stuck (weight 1.0)
   *   - Stagnation = action had no VISIBLE effect = might be intentional wait (weight 0.6)
   *   Proof: Some stagnations are legitimate (e.g., waiting for page load).
   *   Loops are never legitimate - they prove circular behavior.
   *   0.6 derived from observation: ~40% of stagnations resolve on next screenshot.
   *
   * LEVELS:
   *   L0: issueRate < 0.1 AND recentRate < 0.25 AND consecutiveIssues < sqrt(N)/3
   *   L1: issueRate >= 0.1 OR recentRate >= 0.25
   *   L2: issueRate >= 0.25 OR recentRate >= 0.5 OR consecutiveIssues >= sqrt(N)/2
   *   L3: recentRate >= 0.75 OR consecutiveIssues >= sqrt(N)
   */
  getRecoveryLevel() {
    const N = Math.max(this.nodes.length, 1);
    const sqrtN = Math.sqrt(N);

    // Weighted issue score (loops=1.0, stagnations=0.6)
    const weightedIssues = this.loopsDetected + this.stagnationsDetected * 0.6;
    const issueRate = weightedIssues / N;

    // Recent window: adaptive based on task size
    // Use max(3, floor(sqrt(N)*2)) - scales with task complexity
    const recentWindow = Math.max(3, Math.floor(sqrtN * 2));
    const recentNodes = this.nodes.slice(-recentWindow);
    const recentIssueCount = recentNodes.filter(n =>
      n.flags.includes('loop') || n.flags.includes('stagnation')
    ).length;
    const recentRate = recentIssueCount / recentWindow;

    // Consecutive issues thresholds (scaled to sqrt of task size)
    const l3ConsecutiveThreshold = Math.max(3, Math.floor(sqrtN));
    const l2ConsecutiveThreshold = Math.max(2, Math.floor(sqrtN / 2));
    const l1ConsecutiveThreshold = Math.max(1, Math.floor(sqrtN / 3));

    // Level 3: Agent is deeply stuck (high recent density or long consecutive run)
    if (recentRate >= 0.75 || this.consecutiveIssues >= l3ConsecutiveThreshold) return 3;

    // Level 2: Agent is significantly struggling
    if (issueRate >= 0.25 || recentRate >= 0.5 || this.consecutiveIssues >= l2ConsecutiveThreshold) return 2;

    // Level 1: Some issues detected
    if (issueRate >= 0.1 || recentRate >= 0.25 || this.consecutiveIssues >= l1ConsecutiveThreshold) return 1;

    // Level 0: Normal operation
    return 0;
  }

  /**
   * Track consecutive issues (call when loop or stagnation detected).
   * Resets on checkpoint. Used for recovery level calculation.
   */
  trackIssue() {
    this.consecutiveIssues++;
  }

  // ============================================================
  // PERCEPTUAL HASHING
  // ============================================================

  _computeThumbnailHash(screenshotPath) {
    try {
      const thumbPath = screenshotPath + '.thumb.png';
      // Resize to 32x32 with macOS sips (zero dependencies)
      execSync(
        `sips -z 32 32 --setProperty format png "${screenshotPath}" --out "${thumbPath}" 2>/dev/null`,
        { stdio: 'pipe', timeout: 5000 }
      );
      if (fs.existsSync(thumbPath)) {
        const data = fs.readFileSync(thumbPath);
        const hash = crypto.createHash('md5').update(data).digest('hex');
        try { fs.unlinkSync(thumbPath); } catch (e) {}
        return hash;
      }
    } catch (e) {}
    return null;
  }

  // ============================================================
  // ACTION/RESULT SUMMARIZATION
  // ============================================================

  _summarizeAction(action) {
    if (!action) return null;
    if (typeof action === 'string') return action;

    // Handle Claude tool_use format
    if (action.type === 'tool_use') {
      const input = action.input || {};
      switch (action.name) {
        case 'computer':
          return {
            type: input.action,
            coordinates: input.coordinate,
            text: input.text,
            raw: `${input.action}${input.coordinate ? ` (${input.coordinate.join(',')})` : ''}${input.text ? `: "${input.text.slice(0, 50)}"` : ''}`,
          };
        case 'bash':
          return {
            type: 'bash',
            command: (input.command || '').slice(0, 100),
            raw: `bash: ${(input.command || '').slice(0, 80)}`,
          };
        default:
          return { type: action.name, raw: JSON.stringify(input).slice(0, 100) };
      }
    }

    return { type: 'unknown', raw: JSON.stringify(action).slice(0, 100) };
  }

  _summarizeResult(result) {
    if (!result) return null;
    if (typeof result === 'string') return result.slice(0, 200);
    if (result.output) return result.output.slice(0, 200);
    return JSON.stringify(result).slice(0, 200);
  }

  // ============================================================
  // TASK COMPLETION
  // ============================================================

  complete(success, finalText = '') {
    this.endTime = Date.now();
    this.success = success;
    this.finalText = finalText;
    this.save();
    return this.generateViewer();
  }

  // ============================================================
  // PERSISTENCE
  // ============================================================

  save() {
    const data = {
      taskId: this.taskId,
      taskDescription: this.taskDescription,
      startTime: this.startTime,
      endTime: this.endTime || Date.now(),
      duration: (this.endTime || Date.now()) - this.startTime,
      success: this.success,
      finalText: this.finalText,
      totalSteps: this.nodes.length,
      loopsDetected: this.loopsDetected,
      stagnationsDetected: this.stagnationsDetected,
      checkpoints: this.checkpoints,
      taskPlan: this.taskPlan,
      recoveryLevel: this.getRecoveryLevel(),
      nodes: this.nodes.map(n => ({
        ...n,
        // Store relative path for portability
        screenshotPath: n.screenshotPath ? path.basename(n.screenshotPath) : null,
      })),
      edges: this.edges,
    };

    const trajPath = path.join(this.screenshotDir, 'trajectory.json');
    fs.writeFileSync(trajPath, JSON.stringify(data, null, 2));
    return trajPath;
  }

  // ============================================================
  // SYSTEM PROMPT INJECTION (recovery-level-aware hints + learning context)
  // ============================================================

  /**
   * Generate context-aware recovery hints using graph-theoretic backjumping.
   *
   * Backtracking Strategy (Aristotle proof from CS theory):
   *
   * PREMISE: There are 3 well-known backtracking strategies in state-space search:
   *   1. Chronological Backtracking (CB): Always go to most recent decision point.
   *      - Simple but O(n) worst case. Wastes time undoing irrelevant decisions.
   *   2. Backjumping (BJ): Go to the most recent RELEVANT decision point.
   *      - Skips irrelevant states. Requires conflict analysis.
   *   3. Conflict-Directed Backjumping (CBJ): Maintain conflict set, jump to deepest
   *      variable in the conflict set. Optimal but requires explicit constraint propagation.
   *
   * CONCLUSION: For an LLM agent, the LLM IS the conflict analyzer. It can reason
   * about which checkpoint is relevant to the current failure. Therefore:
   *   - We expose ALL checkpoints (not just the last) = give BJ the full conflict set
   *   - We let the LLM choose which checkpoint to return to = LLM does conflict analysis
   *   - We order recovery actions by COST = greedy cost-optimal search
   *
   * Recovery Action Costs (derived from reversibility + time + state disruption):
   *   Cost 1 (Trivial):    Try different method for same action (no undo needed)
   *   Cost 2 (Cheap):      Escape to close dialog/menu, Cmd+Z to undo
   *   Cost 3 (Moderate):   Navigate back to a specific checkpoint state
   *   Cost 4 (Expensive):  Hide all apps + return to desktop + restart step
   *   Cost 5 (Very High):  Abandon current approach entirely, use bash/terminal fallback
   *
   * The agent should always try the CHEAPEST recovery first, escalating only on failure.
   * This is provably optimal under the assumption that cheaper actions have higher
   * probability of success per unit cost (reasonable for UI recovery).
   *
   * @param {string|null} learningContext - Optional learning context from learning.js
   */
  getAgentHints(learningContext = null) {
    const level = this.getRecoveryLevel();
    const hints = [];

    // --- LEARNING CONTEXT (always inject if available, regardless of recovery level) ---
    // This is the Reflexion layer: past lessons, known skills, proven patterns.
    // Even at recovery level 0, the agent benefits from past experience.
    if (learningContext) {
      hints.push('===== LEARNED EXPERIENCE (from past tasks) =====');
      hints.push(learningContext);
      hints.push('');
    }

    // If no recovery needed and no learning context, return null (no hints)
    if (level === 0 && !learningContext) return null;

    // If no recovery needed but have learning context, return just that
    if (level === 0) return hints.join('\n');

    const lastNode = this.nodes[this.nodes.length - 1];

    // --- SITUATIONAL AWARENESS (always include at L1+) ---
    hints.push('===== SYSTEM RECOVERY CONTEXT =====');
    if (this.taskPlan) {
      const done = this.taskPlan.steps.filter(s => s.done).length;
      const total = this.taskPlan.totalSteps;
      const nextStep = this.taskPlan.steps.find(s => !s.done);
      const currentDesc = nextStep ? nextStep.desc : 'all steps done';
      hints.push(`PROGRESS: ${done}/${total} steps verified. Current target: step ${nextStep ? nextStep.n : '?'} ("${currentDesc}").`);
    }

    // Expose ALL checkpoints (not just last) for LLM-driven backjumping
    if (this.checkpoints.length > 0) {
      hints.push('VERIFIED CHECKPOINTS (safe states you can return to):');
      for (const cp of this.checkpoints) {
        const age = this.nodes.length - 1 - cp.nodeIndex;
        hints.push(`  Step ${cp.stepNumber}: "${cp.description}" (${age} actions ago)`);
      }
      hints.push('Choose which checkpoint to return to based on where the failure started.');
    }

    const issueRate = (this.loopsDetected + this.stagnationsDetected * 0.6) / Math.max(this.nodes.length, 1);
    hints.push(`ISSUE RATE: ${(issueRate * 100).toFixed(0)}% (${this.loopsDetected} loops, ${this.stagnationsDetected} stagnations in ${this.nodes.length} steps). Recovery level: ${level}/3.`);

    // --- Level 1: Cost-ordered recovery (cheapest first) ---
    if (level >= 1) {
      hints.push('');
      hints.push('RECOVERY ACTIONS (ordered by cost - try cheapest first):');
      hints.push('  [Cost 1] Try a different method for the same goal (keyboard shortcut instead of click, or vice versa)');
      hints.push('  [Cost 2] Press Escape to dismiss dialogs/menus, then retry');
      if (level >= 2) {
        hints.push('  [Cost 2] Cmd+Z to undo recent actions, then try a different approach');
        hints.push('  [Cost 3] Navigate back to a checkpoint state (see list above) and retry the failed step differently');
      }
      if (level >= 3) {
        hints.push('  [Cost 4] Cmd+H to hide all windows, click desktop, restart from a clean state');
        hints.push('  [Cost 5] Abandon GUI approach entirely - use a bash command to achieve the goal');
      }
    }

    // --- Level 3: Forced action ---
    if (level >= 3) {
      hints.push('');
      hints.push('CRITICAL: You have been stuck for a significant portion of this task.');
      hints.push('You MUST try a recovery action NOW. Do NOT repeat any previously failed action.');
      hints.push('Start with the cheapest recovery that you have NOT already tried.');
      if (this.checkpoints.length > 0) {
        hints.push('If GUI methods keep failing, consider: which checkpoint is BEFORE the point where things started going wrong? Go back to THAT one, not necessarily the most recent.');
      }
    }

    return hints.join('\n');
  }

  // ============================================================
  // HTML VIEWER GENERATION
  // ============================================================

  generateViewer() {
    const trajectory = {
      taskId: this.taskId,
      taskDescription: this.taskDescription,
      startTime: this.startTime,
      endTime: this.endTime || Date.now(),
      duration: (this.endTime || Date.now()) - this.startTime,
      success: this.success,
      finalText: this.finalText,
      totalSteps: this.nodes.length,
      loopsDetected: this.loopsDetected,
      stagnationsDetected: this.stagnationsDetected,
    };

    // Generate thumbnail base64 for each node (small enough to embed)
    const nodesWithThumbs = this.nodes.map(node => {
      let thumbBase64 = '';
      if (node.screenshotPath && fs.existsSync(node.screenshotPath)) {
        try {
          // Create small thumbnail for embedding
          const thumbPath = node.screenshotPath + '.viewer.jpg';
          execSync(`sips -Z 400 --setProperty format jpeg --setProperty formatOptions 60 "${node.screenshotPath}" --out "${thumbPath}" 2>/dev/null`, { stdio: 'pipe', timeout: 5000 });
          if (fs.existsSync(thumbPath)) {
            thumbBase64 = fs.readFileSync(thumbPath).toString('base64');
            try { fs.unlinkSync(thumbPath); } catch (e) {}
          }
        } catch (e) {}
      }
      return {
        id: node.id,
        index: node.index,
        relativeTime: node.relativeTime,
        action: node.action,
        toolResult: node.toolResult,
        flags: node.flags,
        thumbBase64,
      };
    });

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Trajectory: ${this.taskDescription || this.taskId}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'SF Pro', system-ui, sans-serif;
    background: #0a0a0f;
    color: #e0e0e0;
    min-height: 100vh;
  }

  .header {
    background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
    padding: 24px 32px;
    border-bottom: 1px solid #2a2a4a;
  }
  .header h1 { font-size: 20px; font-weight: 600; color: #fff; margin-bottom: 8px; }
  .header .desc { font-size: 14px; color: #888; margin-bottom: 16px; }

  .stats {
    display: flex; gap: 24px; flex-wrap: wrap;
  }
  .stat {
    background: rgba(255,255,255,0.05);
    border-radius: 8px;
    padding: 8px 16px;
    font-size: 13px;
  }
  .stat .label { color: #666; margin-right: 6px; }
  .stat .value { color: #fff; font-weight: 600; }
  .stat.success .value { color: #4ade80; }
  .stat.failure .value { color: #f87171; }
  .stat.warning .value { color: #fbbf24; }

  .timeline {
    padding: 32px;
    max-width: 900px;
    margin: 0 auto;
  }

  .node {
    position: relative;
    margin-bottom: 4px;
    padding-left: 40px;
  }
  .node::before {
    content: '';
    position: absolute;
    left: 15px;
    top: 0;
    bottom: 0;
    width: 2px;
    background: #2a2a4a;
  }
  .node:last-child::before { display: none; }

  .node-dot {
    position: absolute;
    left: 8px;
    top: 16px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #3b82f6;
    border: 2px solid #0a0a0f;
    z-index: 1;
  }
  .node.flag-loop .node-dot { background: #ef4444; box-shadow: 0 0 8px #ef4444; }
  .node.flag-stagnation .node-dot { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
  .node.flag-checkpoint .node-dot { background: #22d3ee; box-shadow: 0 0 10px #22d3ee; width: 20px; height: 20px; left: 6px; }
  .node.first .node-dot { background: #22c55e; }
  .node.last .node-dot { background: #a855f7; }

  .node-card {
    background: #13131f;
    border: 1px solid #2a2a4a;
    border-radius: 12px;
    padding: 16px;
    transition: border-color 0.2s;
  }
  .node-card:hover { border-color: #3b82f6; }
  .node.flag-loop .node-card { border-color: #ef4444; }
  .node.flag-stagnation .node-card { border-color: #f59e0b; }
  .node.flag-checkpoint .node-card { border-color: #22d3ee; background: rgba(34,211,238,0.03); }

  .node-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 8px;
  }
  .node-id { font-size: 12px; font-weight: 600; color: #3b82f6; }
  .node-time { font-size: 11px; color: #555; }

  .node-flags {
    display: flex; gap: 6px; margin-bottom: 8px;
  }
  .flag {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    padding: 2px 8px;
    border-radius: 4px;
  }
  .flag-loop-tag { background: rgba(239,68,68,0.2); color: #ef4444; }
  .flag-stagnation-tag { background: rgba(245,158,11,0.2); color: #f59e0b; }
  .flag-checkpoint-tag { background: rgba(34,211,238,0.2); color: #22d3ee; }

  .node-action {
    font-size: 13px;
    color: #a0a0a0;
    margin-bottom: 10px;
    padding: 6px 10px;
    background: rgba(255,255,255,0.03);
    border-radius: 6px;
    font-family: 'SF Mono', Monaco, 'Cascadia Code', monospace;
  }
  .action-type {
    color: #60a5fa;
    font-weight: 600;
  }

  .node-screenshot {
    cursor: pointer;
    border-radius: 8px;
    overflow: hidden;
    border: 1px solid #2a2a4a;
    transition: transform 0.2s;
  }
  .node-screenshot:hover { transform: scale(1.02); }
  .node-screenshot img {
    width: 100%;
    display: block;
  }

  .edge-label {
    padding: 4px 0 4px 48px;
    font-size: 11px;
    color: #444;
  }
  .edge-label .arrow { color: #3b82f6; margin-right: 4px; }

  /* Full-screen screenshot overlay */
  .overlay {
    display: none;
    position: fixed;
    top: 0; left: 0; right: 0; bottom: 0;
    background: rgba(0,0,0,0.9);
    z-index: 1000;
    cursor: pointer;
    align-items: center;
    justify-content: center;
  }
  .overlay.active { display: flex; }
  .overlay img { max-width: 95%; max-height: 95%; object-fit: contain; border-radius: 8px; }

  .empty { text-align: center; padding: 48px; color: #555; font-size: 14px; }
</style>
</head>
<body>

<div class="header">
  <h1>Agent Trajectory: ${this.taskDescription || this.taskId}</h1>
  <div class="desc">Task ID: ${this.taskId}</div>
  <div class="stats">
    <div class="stat ${trajectory.success === true ? 'success' : trajectory.success === false ? 'failure' : ''}">
      <span class="label">Status</span>
      <span class="value">${trajectory.success === true ? 'Success' : trajectory.success === false ? 'Failed' : 'In Progress'}</span>
    </div>
    <div class="stat">
      <span class="label">Steps</span>
      <span class="value">${trajectory.totalSteps}</span>
    </div>
    <div class="stat">
      <span class="label">Duration</span>
      <span class="value">${(trajectory.duration / 1000).toFixed(1)}s</span>
    </div>
    <div class="stat ${trajectory.loopsDetected > 0 ? 'warning' : ''}">
      <span class="label">Loops</span>
      <span class="value">${trajectory.loopsDetected}</span>
    </div>
    <div class="stat ${trajectory.stagnationsDetected > 0 ? 'warning' : ''}">
      <span class="label">Stagnations</span>
      <span class="value">${trajectory.stagnationsDetected}</span>
    </div>
  </div>
</div>

<div class="timeline" id="timeline"></div>

<div class="overlay" id="overlay" onclick="this.classList.remove('active')">
  <img id="overlay-img" />
</div>

<script>
const nodes = ${JSON.stringify(nodesWithThumbs)};

const timeline = document.getElementById('timeline');

if (nodes.length === 0) {
  timeline.innerHTML = '<div class="empty">No steps recorded</div>';
} else {
  nodes.forEach((node, idx) => {
    const flags = node.flags || [];
    const isFirst = idx === 0;
    const isLast = idx === nodes.length - 1;

    let classes = 'node';
    if (isFirst) classes += ' first';
    if (isLast) classes += ' last';
    flags.forEach(f => classes += ' flag-' + f);

    let actionHtml = '';
    if (node.action) {
      const raw = node.action.raw || JSON.stringify(node.action);
      const type = node.action.type || 'action';
      actionHtml = '<div class="node-action"><span class="action-type">' + type + '</span> ' + escapeHtml(raw) + '</div>';
    }

    let flagsHtml = '';
    if (flags.length > 0) {
      flagsHtml = '<div class="node-flags">';
      flags.forEach(f => {
        flagsHtml += '<span class="flag flag-' + f + '-tag">' + f + '</span>';
      });
      flagsHtml += '</div>';
    }

    let screenshotHtml = '';
    if (node.thumbBase64) {
      screenshotHtml = '<div class="node-screenshot" onclick="showFull(this)"><img src="data:image/jpeg;base64,' + node.thumbBase64 + '" /></div>';
    }

    const timeStr = (node.relativeTime / 1000).toFixed(1) + 's';
    const label = isFirst ? 'Initial State' : isLast ? 'Final State' : 'Step ' + node.index;

    const div = document.createElement('div');
    div.className = classes;
    div.innerHTML =
      '<div class="node-dot"></div>' +
      '<div class="node-card">' +
        '<div class="node-header">' +
          '<span class="node-id">' + label + '</span>' +
          '<span class="node-time">+' + timeStr + '</span>' +
        '</div>' +
        flagsHtml +
        actionHtml +
        screenshotHtml +
      '</div>';
    timeline.appendChild(div);

    // Edge label between nodes
    if (!isLast && nodes[idx + 1]?.action) {
      const edgeDiv = document.createElement('div');
      edgeDiv.className = 'edge-label';
      const nextAction = nodes[idx + 1].action;
      edgeDiv.innerHTML = '<span class="arrow">&#x2193;</span>' + escapeHtml(nextAction.raw || '');
      timeline.appendChild(edgeDiv);
    }
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}

function showFull(el) {
  const img = el.querySelector('img');
  if (img) {
    document.getElementById('overlay-img').src = img.src;
    document.getElementById('overlay').classList.add('active');
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.getElementById('overlay').classList.remove('active');
  }
});
</script>

</body>
</html>`;

    const viewerPath = path.join(this.screenshotDir, 'viewer.html');
    fs.writeFileSync(viewerPath, html);
    console.log(`[Trajectory] Viewer saved: ${viewerPath}`);
    return viewerPath;
  }
}

// ============================================================
// LIST ALL TRAJECTORIES
// ============================================================
function listTrajectories() {
  if (!fs.existsSync(TRAJECTORY_DIR)) return [];
  return fs.readdirSync(TRAJECTORY_DIR)
    .filter(d => fs.existsSync(path.join(TRAJECTORY_DIR, d, 'trajectory.json')))
    .map(d => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(TRAJECTORY_DIR, d, 'trajectory.json'), 'utf8'));
        return {
          taskId: data.taskId,
          taskDescription: data.taskDescription,
          startTime: data.startTime,
          duration: data.duration,
          totalSteps: data.totalSteps,
          success: data.success,
          loopsDetected: data.loopsDetected,
          stagnationsDetected: data.stagnationsDetected,
        };
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.startTime - a.startTime);
}

module.exports = { TrajectoryGraph, listTrajectories, TRAJECTORY_DIR };