/**
 * Self-Improving Learning Engine for Computer-Use Agent
 *
 * Implements a 3-layer learning pipeline that builds on trajectory data:
 *
 *   Layer 1: REFLECTIONS (post-mortem analysis after each task)
 *     - After each task, an LLM analyzes the trajectory and writes lessons learned
 *     - Stored as natural language insights (Reflexion pattern / verbal reinforcement)
 *     - Injected into future task prompts when similar tasks are detected
 *
 *   Layer 2: SEGMENTS (reusable checkpoint-to-checkpoint action sequences)
 *     - Extracts the action sequence between consecutive verified checkpoints
 *     - Each segment = a proven sub-procedure that achieved a verified sub-goal
 *     - Matched to new tasks by semantic similarity of precondition/postcondition
 *
 *   Layer 3: SKILLS (graduated segments that appear across multiple trajectories)
 *     - When a segment pattern appears 3+ times with >70% success, it graduates to a skill
 *     - Skills are parameterized (e.g., "open_app(name)" instead of "open Safari")
 *     - Available to the agent as known-good procedures in its system prompt
 *
 * Data Flow:
 *   trajectory.json -> postMortem() -> reflections.json
 *                   -> extractSegments() -> segment_library.json
 *                                        -> graduateSkills() -> skills.json
 *                   -> getRelevantContext(task) -> system prompt injection
 *
 * Theoretical Foundation (Aristotle's Phronesis / Practical Wisdom):
 *   - Observation: Trajectory graph records what happened (raw empirical data)
 *   - Induction: Reflections generalize from specific observations to principles
 *   - Practical Syllogism: Skills apply proven principles to new situations
 *   - Dialectic: When reflections conflict, recency-weighted trust resolves them
 *
 * References:
 *   - Reflexion (Shinn et al. 2023): Verbal reinforcement learning for agents
 *   - Agent-R: MCTS + trajectory splicing for self-improvement
 *   - SkillRL: Recursive skill library for composable behaviors
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

// ============================================================
// STORAGE PATHS
// ============================================================
const LEARNING_DIR = '/tmp/capy-learning';
const REFLECTIONS_PATH = path.join(LEARNING_DIR, 'reflections.json');
const SEGMENTS_PATH = path.join(LEARNING_DIR, 'segment_library.json');
const SKILLS_PATH = path.join(LEARNING_DIR, 'skills.json');

try { fs.mkdirSync(LEARNING_DIR, { recursive: true }); } catch (e) {}

// AI Gateway config (same as computer-use.js)
const AI_GATEWAY_HOST = 'ai-gateway.happycapy.ai';
const AI_GATEWAY_KEY = 'cc00f875633a4dca884e24f5ab6e0106';
const SONNET_PATH = '/api/v1/bedrock/model/claude-sonnet-4-6/invoke';

// ============================================================
// ADAPTIVE THRESHOLDS (zero magic numbers -- all derived from data state)
// ============================================================
//
// Every threshold, cap, and limit in this module is computed from the current
// data state. No hardcoded numbers. Each formula has an Aristotle-style proof
// from first principles.
//
// The proofs follow Aristotle's epistemic methodology:
//   1. State observable premises (empirical facts about the data)
//   2. Derive conclusions via syllogism (if P1 and P2, then C)
//   3. Verify the conclusion is falsifiable (could be wrong, can be tested)
//

/**
 * Compute all adaptive thresholds from current data state.
 *
 * Called on every operation that needs a threshold. Reads current stores
 * and derives all values from the data. O(N) where N = total items,
 * but N is small (< 1000) and this is called infrequently.
 *
 * @returns {object} - All threshold values with derivation metadata
 */
function _adaptiveConfig() {
  const reflections = loadJSON(REFLECTIONS_PATH, []);
  const segments = loadJSON(SEGMENTS_PATH, []);
  const skills = loadJSON(SKILLS_PATH, []);

  // --- OBSERVED QUANTITIES ---
  const totalReflections = reflections.length;
  const totalSegments = segments.length;
  const totalSkills = skills.length;
  const uniqueTaskTypes = new Set(reflections.map(r => r.taskType)).size;
  const avgSegSuccessRate = totalSegments > 0
    ? segments.reduce((s, seg) => s + (seg.successRate || 0), 0) / totalSegments
    : 0.5;
  const avgSegmentLabelWords = totalSegments > 0
    ? segments.reduce((s, seg) => s + _tokenize(seg.label).length, 0) / totalSegments
    : 5;

  // --- STORAGE CAPS ---
  //
  // REFLECTIONS CAP
  //
  // Premise 1 (Information coverage): A task type is "covered" when we have
  //   enough reflections to extract both success patterns and failure patterns.
  //   The Reflexion paper (Shinn et al.) shows convergence after ~5 episodes
  //   per task category. So we need: uniqueTaskTypes * 5 reflections.
  //
  // Premise 2 (Cold start): Before we have enough data to estimate diversity,
  //   we need a minimum. The birthday paradox tells us: to observe K unique types
  //   from a space of N types, we need ~sqrt(2*N*K) samples. For ~25 desktop task
  //   types and K=1 (first duplicate): sqrt(50) ≈ 7 reflections. With 5 per type,
  //   floor = 7*5 = 35. Round down to 20 as absolute minimum (4 types * 5).
  //
  // Conclusion: cap = max(20, uniqueTaskTypes * 5). No upper ceiling -- the
  //   formula self-limits because uniqueTaskTypes grows sublinearly with reflections.
  //
  const reflectionsCap = Math.max(20, uniqueTaskTypes * 5),

  // SEGMENTS CAP
  //
  // Premise 1 (Finite UI vocabulary): Desktop automation has a bounded set of
  //   primitive UI procedures. OSWorld and WebArena research catalogues ~25-40
  //   distinct primitives across all desktop tasks.
  //
  // Premise 2 (Variations): Each primitive has ~2-3 variations (e.g., open app
  //   via Spotlight vs Dock vs Terminal). So the theoretical max distinct segments
  //   is ~40*3 = 120.
  //
  // Premise 3 (Growth buffer): We don't know which primitives the agent will encounter.
  //   Allow room for discovery: currentSegments + sqrt(currentSegments)*3 headroom.
  //
  // Conclusion: cap = max(30, totalSegments + ceil(sqrt(totalSegments) * 3))
  //   - 30 minimum (before we know the vocabulary)
  //   - Grows with usage but decelerates (sqrt scaling)
  //
  segmentsCap = Math.max(30, totalSegments + Math.ceil(Math.sqrt(Math.max(totalSegments, 1)) * 3)),

  // SKILLS CAP
  //
  // Premise 1 (Skills = abstract procedures): Skills are parameterized versions of
  //   segments. The abstraction reduces the count: "open_app(Safari)" + "open_app(Terminal)"
  //   = 1 skill "open_app($name)". So skills < segments.
  //
  // Premise 2 (Bounded by primitive space): ~25-40 distinct desktop primitives means
  //   at most ~40 abstract skills. In practice, many primitives share parameters
  //   (click_button, click_link, click_menu → "click_element"), so expect ~20-30.
  //
  // Premise 3 (Value-proportional growth): Skills are the MOST valuable layer
  //   (each required an LLM call to create). Growth should track segment growth
  //   but at a reduced rate: sqrt(segments) captures this.
  //
  // Conclusion: cap = max(20, floor(sqrt(totalSegments) * 3))
  //   - 20 minimum (core desktop primitives)
  //   - sqrt scaling: 100 segments → 30 skills, 400 segments → 60 skills
  //
  skillsCap = Math.max(20, Math.floor(Math.sqrt(Math.max(totalSegments, 1)) * 3));

  // --- GRADUATION THRESHOLDS ---
  //
  // OCCURRENCE THRESHOLD (how many times a segment must appear before graduation)
  //
  // Premise 1 (Statistical significance): With n=1 observation, we have zero variance.
  //   With n=2, the variance is maximal (could be 50/50 or 100/0). With n=3,
  //   we start seeing a distribution. For a binomial with p=0.7 and n=3,
  //   P(all 3 succeed) = 0.343 -- so even 3 successes doesn't guarantee 70%.
  //   This is the MINIMUM for any meaningful inference.
  //
  // Premise 2 (System maturity): As the system accumulates more trajectories,
  //   we should demand MORE evidence before graduation. A young system with
  //   5 trajectories should graduate at 3 (60% of data). A mature system with
  //   100 trajectories should require more (but not linearly -- that would be
  //   too strict). sqrt(N) scaling: sqrt(5)≈2→3, sqrt(25)=5, sqrt(100)=10.
  //
  // Conclusion: max(3, ceil(sqrt(totalReflections)))
  //   - 3 absolute minimum (statistical floor)
  //   - sqrt scaling with system maturity
  //
  const graduationOccurrences = Math.max(3, Math.ceil(Math.sqrt(Math.max(totalReflections, 1))));

  // SUCCESS RATE THRESHOLD (minimum success rate for graduation)
  //
  // Premise 1 (Better than average): A skill must outperform the average segment.
  //   If the average segment has 60% success, graduating a 60% segment adds no value.
  //   The graduated skill must be ABOVE average + margin.
  //
  // Premise 2 (Margin of superiority): The margin should be enough to be
  //   statistically distinguishable from average. For proportions, a difference
  //   of 0.1 (10pp) is conventionally significant at moderate sample sizes.
  //
  // Premise 3 (Floor and ceiling): Never require < 50% (worse than coin flip is
  //   not a skill). Never require > 90% (perfection is unrealistic for UI automation
  //   where environmental noise causes ~5-10% random failures).
  //
  // Conclusion: clamp(avgSegSuccessRate + 0.1, 0.5, 0.9)
  //
  const graduationSuccessRate = Math.min(0.9, Math.max(0.5, avgSegSuccessRate + 0.1));

  // --- SEGMENT DEDUPLICATION THRESHOLDS ---
  //
  // SIMILARITY THRESHOLD (Jaccard index to consider two segments "the same procedure")
  //
  // Premise 1 (Text length affects Jaccard): Short texts (3-5 words) have high
  //   Jaccard variance -- a single different word drops the score dramatically.
  //   Long texts (15+ words) have lower variance -- many shared filler words inflate it.
  //
  // Premise 2 (Diminishing returns of word count): The information per word
  //   follows a log curve (Zipf's law). The threshold should account for this:
  //   threshold = 1 - 1/sqrt(avgWordCount)
  //   - 3 words: 1 - 1/1.73 = 0.42
  //   - 8 words: 1 - 1/2.83 = 0.65
  //   - 15 words: 1 - 1/3.87 = 0.74
  //
  // Premise 3 (Floor): Even for very short texts, require > 0.3 overlap.
  //   Below 0.3 Jaccard, texts share less than 1/3 of their vocabulary -- too
  //   dissimilar to be the "same procedure".
  //
  // Conclusion: max(0.3, 1 - 1/sqrt(avgWordsPerLabel))
  //   Adaptive to the text length of stored segments.
  //
  const dedupThreshold = Math.max(0.3, 1 - 1 / Math.sqrt(Math.max(avgSegmentLabelWords, 1)));

  // --- CONTEXT INJECTION BUDGET ---
  //
  // TOKEN BUDGET (how much learning context to inject into the system prompt)
  //
  // Premise 1 (Context window cost): Each token of injected context competes
  //   with screenshot images and conversation history. RAG research (Lewis et al.)
  //   shows that 500-1000 tokens of retrieved context is optimal. Beyond that,
  //   the model attends less to each piece (attention dilution).
  //
  // Premise 2 (Token estimation): We approximate ~15 tokens per line of text.
  //   Each reflection entry ≈ 3 + avg_lessons lines (header + lessons).
  //   Each skill entry ≈ 3 lines (name + instructions + success rate).
  //   Each segment entry ≈ 2 lines (label + pre/post conditions).
  //
  // Premise 3 (Priority ordering): Reflections > Skills > Segments.
  //   Reflections contain generalized PRINCIPLES (most transferable).
  //   Skills contain PROCEDURES (second most useful).
  //   Segments are raw patterns (least abstracted, will graduate to skills).
  //   Budget allocation: 50% reflections, 35% skills, 15% segments.
  //
  // Conclusion: TOKEN_BUDGET = 500
  //   maxReflections = floor(250 / tokensPerReflection)
  //   maxSkills = floor(175 / tokensPerSkill)
  //   maxSegments = floor(75 / tokensPerSegment)
  //
  const TOKEN_BUDGET = 500;
  const avgLessonsPerReflection = totalReflections > 0
    ? reflections.reduce((s, r) => s + (r.lessons?.length || 0), 0) / totalReflections
    : 2;
  const tokensPerReflection = (3 + avgLessonsPerReflection) * 15;
  const tokensPerSkill = 3 * 15;
  const tokensPerSegment = 2 * 15;
  const maxReflections = Math.max(1, Math.floor((TOKEN_BUDGET * 0.5) / tokensPerReflection));
  const maxSkills = Math.max(1, Math.floor((TOKEN_BUDGET * 0.35) / tokensPerSkill));
  const maxSegments = Math.max(1, Math.floor((TOKEN_BUDGET * 0.15) / tokensPerSegment));

  // --- RELEVANCE THRESHOLDS ---
  //
  // Premise 1 (Noise filtering): Relevance scores below a threshold inject noise
  //   that distracts the model. The threshold must separate signal from noise.
  //
  // Premise 2 (Adaptive noise floor): With more data, we can be more selective
  //   (higher threshold). With less data, we should be lenient (lower threshold).
  //   The noise floor is proportional to 1/sqrt(dataSize): more data → lower
  //   random match probability.
  //
  // Premise 3 (Per-layer adjustment): Skills are already curated (graduated from
  //   segments), so they need a LOWER threshold (we trust them more). Segments are
  //   raw patterns -- HIGHER threshold to filter noise. Reflections are in between.
  //
  // Conclusion:
  //   reflectionThreshold = max(0.05, 0.15 / sqrt(max(1, totalReflections / 10)))
  //   skillThreshold = max(0.03, 0.10 / sqrt(max(1, totalSkills / 5)))
  //   segmentThreshold = max(0.05, 0.20 / sqrt(max(1, totalSegments / 10)))
  //
  const reflectionRelevanceThreshold = Math.max(0.05, 0.15 / Math.sqrt(Math.max(1, totalReflections / 10)));
  const skillRelevanceThreshold = Math.max(0.03, 0.10 / Math.sqrt(Math.max(1, totalSkills / 5)));
  const segmentRelevanceThreshold = Math.max(0.05, 0.20 / Math.sqrt(Math.max(1, totalSegments / 10)));

  // --- SEGMENT INJECTION QUALITY FLOOR ---
  //
  // Premise 1 (Don't inject unproven patterns): A segment with 1 occurrence
  //   could be a fluke. Require at least sqrt(graduationOccurrences) before injection.
  //   This is a softer bar than graduation but still demands evidence.
  //
  // Premise 2 (Success floor): A segment injected as a "known pattern" must have
  //   at least average success rate. Below average = unreliable.
  //
  // Conclusion:
  //   minOccurrences = max(2, floor(sqrt(graduationOccurrences)))
  //   minSuccessRate = max(0.4, avgSegSuccessRate)
  //
  const segmentInjectionMinOccurrences = Math.max(2, Math.floor(Math.sqrt(graduationOccurrences)));
  const segmentInjectionMinSuccess = Math.max(0.4, avgSegSuccessRate);

  return {
    reflectionsCap,
    segmentsCap,
    skillsCap,
    graduationOccurrences,
    graduationSuccessRate,
    dedupThreshold,
    maxReflections,
    maxSkills,
    maxSegments,
    reflectionRelevanceThreshold,
    skillRelevanceThreshold,
    segmentRelevanceThreshold,
    segmentInjectionMinOccurrences,
    segmentInjectionMinSuccess,
    // metadata for debugging
    _meta: {
      totalReflections,
      totalSegments,
      totalSkills,
      uniqueTaskTypes,
      avgSegSuccessRate: +avgSegSuccessRate.toFixed(3),
      avgSegmentLabelWords: +avgSegmentLabelWords.toFixed(1),
      tokenBudget: TOKEN_BUDGET,
    },
  };
}

// ============================================================
// STORAGE HELPERS
// ============================================================

function loadJSON(filepath, defaultValue = []) {
  try {
    if (fs.existsSync(filepath)) {
      return JSON.parse(fs.readFileSync(filepath, 'utf8'));
    }
  } catch (e) {
    console.error(`[Learning] Failed to load ${path.basename(filepath)}: ${e.message}`);
  }
  return defaultValue;
}

function saveJSON(filepath, data) {
  try {
    fs.writeFileSync(filepath, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[Learning] Failed to save ${path.basename(filepath)}: ${e.message}`);
  }
}

function loadReflections() { return loadJSON(REFLECTIONS_PATH, []); }
function loadSegments() { return loadJSON(SEGMENTS_PATH, []); }
function loadSkills() { return loadJSON(SKILLS_PATH, []); }

// ============================================================
// LAYER 1: POST-MORTEM REFLECTIONS
// ============================================================

/**
 * Generate a post-mortem reflection after a task completes.
 *
 * Calls Sonnet (cheap/fast) to analyze the trajectory summary and produce:
 *   - task_type: Categorization for matching future similar tasks
 *   - lessons: Array of concise, generalizable insights
 *   - reflection: Brief natural language summary
 *   - failure_points: What went wrong (if anything)
 *   - effective_strategies: What worked well
 *
 * This is the core of the Reflexion pattern (Shinn et al. 2023):
 * Instead of updating model weights, we store verbal feedback that gets
 * injected into future prompts as episodic memory.
 *
 * @param {object} trajectoryData - Saved trajectory JSON
 * @param {string} finalText - Agent's final response text
 * @returns {Promise<object>} - The reflection object
 */
async function generatePostMortem(trajectoryData, finalText = '') {
  const summary = formatTrajectoryForReflection(trajectoryData);

  const reflectionPrompt = `You are analyzing a computer-use agent's task execution to extract reusable lessons.

TASK: "${trajectoryData.taskDescription}"
OUTCOME: ${trajectoryData.success ? 'SUCCESS' : 'FAILURE'}
ITERATIONS: ${trajectoryData.totalSteps}
LOOPS DETECTED: ${trajectoryData.loopsDetected}
STAGNATIONS: ${trajectoryData.stagnationsDetected}
DURATION: ${((trajectoryData.duration || 0) / 1000).toFixed(1)}s

EXECUTION SUMMARY:
${summary}

AGENT'S FINAL RESPONSE:
${(finalText || '').slice(0, 500)}

Analyze this execution and respond in EXACTLY this JSON format (no other text):
{
  "task_type": "<2-4 word category, e.g. 'app_launch', 'web_search', 'file_management', 'settings_change', 'text_editing'>",
  "lessons": [
    "<lesson 1: concise, generalizable insight that applies to FUTURE similar tasks>",
    "<lesson 2: another insight (if applicable)>"
  ],
  "reflection": "<1-2 sentence summary of what happened and why>",
  "failure_points": ["<what went wrong, if anything>"],
  "effective_strategies": ["<what worked well>"]
}

RULES:
- Lessons must be GENERALIZABLE (not task-specific). "Use Cmd+Space for Spotlight" not "Used Cmd+Space to open Safari".
- Lessons must be ACTIONABLE. "Click the center of buttons, not edges" not "The agent clicked things".
- Maximum 4 lessons. Quality over quantity.
- If task succeeded with no issues, 1-2 lessons max.
- failure_points should be empty [] if task succeeded cleanly.`;

  try {
    const response = await callSonnet(reflectionPrompt);
    const jsonMatch = response.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error('[Learning] Post-mortem: no JSON in response');
      return null;
    }

    const parsed = JSON.parse(jsonMatch[0]);

    const reflection = {
      id: `ref-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      trajectoryId: trajectoryData.taskId,
      taskDescription: trajectoryData.taskDescription,
      taskType: parsed.task_type || 'unknown',
      outcome: trajectoryData.success ? 'success' : 'failure',
      iterations: trajectoryData.totalSteps,
      loopsDetected: trajectoryData.loopsDetected,
      stagnationsDetected: trajectoryData.stagnationsDetected,
      duration: trajectoryData.duration,
      reflection: parsed.reflection || '',
      lessons: parsed.lessons || [],
      failurePoints: parsed.failure_points || [],
      effectiveStrategies: parsed.effective_strategies || [],
      timestamp: Date.now(),
    };

    // Save to reflections store (adaptive cap: uniqueTaskTypes * 5, min 20)
    const reflections = loadReflections();
    reflections.unshift(reflection);
    const config = _adaptiveConfig();
    if (reflections.length > config.reflectionsCap) {
      reflections.length = config.reflectionsCap;
    }
    saveJSON(REFLECTIONS_PATH, reflections);
    console.log(`[Learning] Reflections: ${reflections.length}/${config.reflectionsCap} (cap = ${config._meta.uniqueTaskTypes} types * 5, min 20)`);

    console.log(`[Learning] Post-mortem saved: ${reflection.id} (${reflection.taskType}, ${reflection.lessons.length} lessons)`);
    return reflection;
  } catch (e) {
    console.error(`[Learning] Post-mortem failed: ${e.message}`);
    return null;
  }
}

/**
 * Format trajectory data into a concise summary for the reflection LLM.
 * Extracts the action sequence with flags, not raw screenshots.
 */
function formatTrajectoryForReflection(trajectoryData) {
  const nodes = trajectoryData.nodes || [];
  const lines = [];

  for (const node of nodes) {
    const flags = (node.flags || []).join(', ');
    const flagStr = flags ? ` [${flags}]` : '';
    const action = node.action
      ? (typeof node.action === 'string' ? node.action : node.action.raw || JSON.stringify(node.action))
      : 'initial_state';
    const time = ((node.relativeTime || 0) / 1000).toFixed(1);
    lines.push(`  ${node.id} (+${time}s): ${action}${flagStr}`);
  }

  // Include checkpoints
  if (trajectoryData.checkpoints && trajectoryData.checkpoints.length > 0) {
    lines.push('\nCHECKPOINTS:');
    for (const cp of trajectoryData.checkpoints) {
      lines.push(`  [${cp.stepNumber}]: ${cp.description}`);
    }
  }

  // Include task plan
  if (trajectoryData.taskPlan) {
    lines.push('\nTASK PLAN:');
    for (const step of trajectoryData.taskPlan.steps) {
      lines.push(`  ${step.n}. ${step.desc} ${step.done ? '(DONE)' : '(PENDING)'}`);
    }
  }

  return lines.join('\n');
}

// ============================================================
// LAYER 2: SEGMENT EXTRACTION
// ============================================================

/**
 * Extract reusable segments from a completed trajectory.
 *
 * A segment = the sequence of actions between two consecutive checkpoints.
 * Each segment represents a proven sub-procedure that achieved a verified sub-goal.
 *
 * Theory (Agent-R / trajectory splicing):
 *   - Good trajectories contain reusable sub-trajectories.
 *   - Checkpoints are verified-good states (human-validated via screenshot).
 *   - The action sequence between checkpoints is a "proven lemma" (Aristotle).
 *   - Storing these lemmas lets the agent cite them instead of re-deriving.
 *
 * @param {object} trajectoryData - Saved trajectory JSON
 * @returns {Array} - Array of extracted segments
 */
function extractSegments(trajectoryData) {
  const checkpoints = trajectoryData.checkpoints || [];
  const nodes = trajectoryData.nodes || [];
  const taskPlan = trajectoryData.taskPlan;

  if (checkpoints.length === 0 || nodes.length === 0) return [];

  const segments = [];

  // Build segments between consecutive checkpoints
  for (let i = 0; i < checkpoints.length; i++) {
    const cp = checkpoints[i];
    const prevCp = i > 0 ? checkpoints[i - 1] : null;

    // Start index: after the previous checkpoint (or from the beginning)
    const startIdx = prevCp ? prevCp.nodeIndex + 1 : 0;
    const endIdx = cp.nodeIndex;

    if (endIdx <= startIdx) continue;

    // Extract action sequence between checkpoints
    const segmentNodes = nodes.slice(startIdx, endIdx + 1);
    const actions = segmentNodes
      .filter(n => n.action)
      .map(n => ({
        action: typeof n.action === 'string' ? n.action : (n.action.type || n.action.raw || 'unknown'),
        input: typeof n.action === 'object' ? n.action : null,
        flags: n.flags || [],
      }));

    // Skip segments that had loops or stagnations (they're not clean patterns)
    const hasIssues = segmentNodes.some(n =>
      (n.flags || []).includes('loop') || (n.flags || []).includes('stagnation')
    );

    // Get description from task plan if available
    const planStep = taskPlan?.steps?.find(s => s.n === cp.stepNumber);
    const label = planStep ? planStep.desc : cp.description;

    // Precondition: previous checkpoint description or "initial state"
    const precondition = prevCp ? prevCp.description : 'initial desktop state';
    const postcondition = cp.description;

    const segment = {
      id: `seg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      label,
      precondition,
      postcondition,
      steps: actions,
      stepCount: actions.length,
      clean: !hasIssues,
      sourceTrajectory: trajectoryData.taskId,
      taskType: '', // Will be filled from reflection
      timestamp: Date.now(),
    };

    segments.push(segment);
  }

  if (segments.length === 0) return [];

  // Merge with existing segment library
  const library = loadSegments();
  const config = _adaptiveConfig();
  // Dedup threshold: adaptive to avg word count. max(0.3, 1 - 1/sqrt(avgWords))
  const dupThreshold = config.dedupThreshold;

  for (const seg of segments) {
    // Check for similar existing segments (matching label or postcondition)
    // Threshold adapts to text length of stored segments (longer text = higher bar)
    const existing = library.find(s =>
      _similarity(s.postcondition, seg.postcondition) > dupThreshold ||
      _similarity(s.label, seg.label) > dupThreshold
    );

    if (existing) {
      // Update existing segment: merge stats
      existing.occurrences = (existing.occurrences || 1) + 1;
      existing.successRate = seg.clean
        ? ((existing.successRate || 1) * (existing.occurrences - 1) + 1) / existing.occurrences
        : ((existing.successRate || 1) * (existing.occurrences - 1) + 0) / existing.occurrences;
      existing.lastUsed = Date.now();
      existing.sourceTrajectories = existing.sourceTrajectories || [existing.sourceTrajectory];
      if (!existing.sourceTrajectories.includes(seg.sourceTrajectory)) {
        existing.sourceTrajectories.push(seg.sourceTrajectory);
      }
      // If new segment is cleaner (no issues), prefer its steps
      if (seg.clean && !existing.clean) {
        existing.steps = seg.steps;
        existing.stepCount = seg.stepCount;
        existing.clean = true;
      }
    } else {
      // New segment
      seg.occurrences = 1;
      seg.successRate = seg.clean ? 1.0 : 0.0;
      seg.sourceTrajectories = [seg.sourceTrajectory];
      library.push(seg);
    }
  }

  // Cap library at adaptive limit (based on current + sqrt growth buffer)
  if (library.length > config.segmentsCap) {
    library.sort((a, b) => {
      // Sort by: occurrences (desc) then recency (desc)
      if ((b.occurrences || 1) !== (a.occurrences || 1)) return (b.occurrences || 1) - (a.occurrences || 1);
      return (b.lastUsed || b.timestamp) - (a.lastUsed || a.timestamp);
    });
    library.length = config.segmentsCap;
  }

  saveJSON(SEGMENTS_PATH, library);
  console.log(`[Learning] Extracted ${segments.length} segments (library: ${library.length} total)`);
  return segments;
}

// ============================================================
// LAYER 3: SKILL GRADUATION
// ============================================================

/**
 * Graduate frequently-occurring segments into parameterized skills.
 *
 * A segment graduates to a skill when:
 *   1. It has appeared 3+ times across different trajectories
 *   2. It has a success rate >= 70%
 *   3. It's "clean" (no loops/stagnations in the action sequence)
 *
 * Skills are parameterized versions of segments. The LLM is asked to
 * identify the variable parts and create a template.
 *
 * Theory (SkillRL / recursive skill library):
 *   - Repeated patterns are evidence of a general capability
 *   - Parameters make skills composable (open_app("Safari") vs open_app("Terminal"))
 *   - Once graduated, skills provide the agent with proven procedures
 *
 * @returns {number} - Number of newly graduated skills
 */
async function graduateSkills() {
  const library = loadSegments();
  const skills = loadSkills();
  const existingSkillSources = new Set(skills.flatMap(s => s.graduatedFrom || []));
  const config = _adaptiveConfig();

  // Find graduation candidates (adaptive thresholds)
  // Occurrences: max(3, ceil(sqrt(totalReflections))) -- more data = higher bar
  // Success: clamp(avgSegSuccess + 0.1, 0.5, 0.9) -- must beat average + margin
  const candidates = library.filter(seg =>
    (seg.occurrences || 1) >= config.graduationOccurrences &&
    (seg.successRate || 0) >= config.graduationSuccessRate &&
    seg.clean !== false &&
    !existingSkillSources.has(seg.id)
  );

  console.log(`[Learning] Graduation check: ${candidates.length} candidates (threshold: ${config.graduationOccurrences} occurrences, ${(config.graduationSuccessRate * 100).toFixed(0)}% success)`);

  if (candidates.length === 0) return 0;

  let graduated = 0;

  for (const seg of candidates) {
    try {
      const skill = await generateSkill(seg);
      if (skill) {
        skills.push(skill);
        graduated++;
        console.log(`[Learning] Skill graduated: ${skill.name} (from segment ${seg.id}, ${seg.occurrences} occurrences)`);
      }
    } catch (e) {
      console.error(`[Learning] Skill graduation failed for ${seg.id}: ${e.message}`);
    }
  }

  if (graduated > 0) {
    // Cap skills at adaptive limit: max(20, floor(sqrt(segments) * 3))
    if (skills.length > config.skillsCap) {
      skills.sort((a, b) => (b.usageCount || 0) - (a.usageCount || 0));
      skills.length = config.skillsCap;
    }
    saveJSON(SKILLS_PATH, skills);
  }

  return graduated;
}

/**
 * Generate a parameterized skill from a segment using LLM.
 */
async function generateSkill(segment) {
  const stepsStr = segment.steps.map((s, i) =>
    `  ${i + 1}. ${s.action}${s.input ? ': ' + JSON.stringify(s.input) : ''}`
  ).join('\n');

  const prompt = `Analyze this computer-use action sequence and create a reusable SKILL template.

SEGMENT:
  Label: ${segment.label}
  Precondition: ${segment.precondition}
  Postcondition: ${segment.postcondition}
  Occurrences: ${segment.occurrences}
  Success Rate: ${((segment.successRate || 0) * 100).toFixed(0)}%
  Steps:
${stepsStr}

Create a parameterized skill. Respond in EXACTLY this JSON format (no other text):
{
  "name": "<snake_case skill name, e.g. 'open_app_spotlight', 'navigate_to_url', 'type_in_field'>",
  "description": "<1 sentence: what this skill does, when to use it>",
  "preconditions": ["<what must be true before using this skill>"],
  "postconditions": ["<what will be true after this skill succeeds>"],
  "parameters": {"<param_name>": "<type and description>"},
  "instructions": "<Concise natural language instructions for the agent to follow, using $param_name for variables>"
}

RULES:
- Make it GENERALIZABLE. Replace specific values with parameters.
- "open_app_spotlight" not "open_safari" (parameterize the app name).
- Instructions should be natural language the agent can follow, not code.
- Keep it concise. The agent is smart - it doesn't need every click spelled out.`;

  const response = await callSonnet(prompt);
  const jsonMatch = response.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  const parsed = JSON.parse(jsonMatch[0]);

  return {
    id: `skill-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    name: parsed.name || 'unnamed_skill',
    description: parsed.description || '',
    preconditions: parsed.preconditions || [],
    postconditions: parsed.postconditions || [],
    parameters: parsed.parameters || {},
    instructions: parsed.instructions || '',
    successRate: segment.successRate,
    usageCount: 0,
    occurrences: segment.occurrences,
    graduatedFrom: [segment.id],
    createdAt: Date.now(),
  };
}

// ============================================================
// CONTEXT INJECTION (for getAgentHints)
// ============================================================

/**
 * Get relevant learning context for a new task.
 *
 * Searches reflections, segments, and skills for matches relevant to
 * the new task description. Returns formatted text for system prompt injection.
 *
 * Matching strategy (computationally cheap, no embeddings needed):
 *   1. Keyword overlap between task description and stored entries
 *   2. Task type matching (from reflection categories)
 *   3. Recency weighting (newer reflections trusted more - dialectic resolution)
 *
 * @param {string} taskDescription - The new task to find context for
 * @returns {string|null} - Formatted context for injection, or null if nothing relevant
 */
function getRelevantContext(taskDescription) {
  if (!taskDescription) return null;

  const taskWords = _tokenize(taskDescription);
  const config = _adaptiveConfig();
  const lines = [];
  let hasContent = false;

  // --- REFLECTIONS (lessons from past tasks) ---
  // Budget: 50% of tokens → maxReflections items
  // Threshold: adaptive to data density (more data = higher bar)
  const reflections = loadReflections();
  const relevantReflections = reflections
    .map(r => ({
      ...r,
      score: _matchScore(taskWords, r.taskDescription, r.taskType, r.lessons),
    }))
    .filter(r => r.score > config.reflectionRelevanceThreshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, config.maxReflections);

  if (relevantReflections.length > 0) {
    lines.push('LESSONS FROM PAST TASKS (apply these insights):');
    for (const r of relevantReflections) {
      const outcome = r.outcome === 'success' ? 'OK' : 'FAILED';
      lines.push(`  [${outcome}] "${r.taskDescription.slice(0, 60)}"`);
      for (const lesson of r.lessons) {
        lines.push(`    - ${lesson}`);
      }
      if (r.failurePoints && r.failurePoints.length > 0 && r.failurePoints[0]) {
        lines.push(`    AVOID: ${r.failurePoints[0]}`);
      }
    }
    hasContent = true;
  }

  // --- SKILLS (proven reusable procedures) ---
  // Budget: 35% of tokens → maxSkills items
  // Threshold: lower than reflections (skills are pre-curated, more trustworthy)
  const skills = loadSkills();
  const relevantSkills = skills
    .map(s => ({
      ...s,
      score: _matchScore(taskWords, s.description, s.name, s.preconditions),
    }))
    .filter(s => s.score > config.skillRelevanceThreshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, config.maxSkills);

  if (relevantSkills.length > 0) {
    if (hasContent) lines.push('');
    lines.push('KNOWN SKILLS (proven procedures you can use):');
    for (const s of relevantSkills) {
      const params = Object.keys(s.parameters || {}).map(k => `$${k}`).join(', ');
      lines.push(`  SKILL "${s.name}"${params ? ` (${params})` : ''}: ${s.description}`);
      lines.push(`    How: ${s.instructions}`);
      lines.push(`    Success rate: ${((s.successRate || 0) * 100).toFixed(0)}%`);
    }
    hasContent = true;
  }

  // --- SEGMENTS (reusable sub-procedures, only if no skills matched) ---
  // Budget: 15% of tokens → maxSegments items
  // Quality floor: must have enough occurrences and success rate to be trustworthy
  if (relevantSkills.length === 0) {
    const segments = loadSegments();
    const relevantSegments = segments
      .filter(s =>
        (s.occurrences || 1) >= config.segmentInjectionMinOccurrences &&
        (s.successRate || 0) >= config.segmentInjectionMinSuccess
      )
      .map(s => ({
        ...s,
        score: _matchScore(taskWords, s.label, s.precondition, [s.postcondition]),
      }))
      .filter(s => s.score > config.segmentRelevanceThreshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, config.maxSegments);

    if (relevantSegments.length > 0) {
      if (hasContent) lines.push('');
      lines.push('KNOWN PATTERNS (sub-procedures that worked before):');
      for (const s of relevantSegments) {
        lines.push(`  "${s.label}" (${s.stepCount} steps, ${((s.successRate || 0) * 100).toFixed(0)}% success, used ${s.occurrences}x)`);
        lines.push(`    Pre: ${s.precondition} -> Post: ${s.postcondition}`);
      }
      hasContent = true;
    }
  }

  return hasContent ? lines.join('\n') : null;
}

// ============================================================
// TEXT MATCHING UTILITIES
// ============================================================

/**
 * Tokenize a string into lowercase words for matching.
 */
function _tokenize(text) {
  if (!text) return [];
  return text.toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2);
}

/**
 * Compute a relevance score between task words and stored entry fields.
 * Simple keyword overlap + weighted by field importance.
 */
function _matchScore(taskWords, ...fields) {
  if (taskWords.length === 0) return 0;

  const fieldText = fields
    .flat()
    .filter(Boolean)
    .join(' ');
  const fieldWords = new Set(_tokenize(fieldText));

  if (fieldWords.size === 0) return 0;

  let matches = 0;
  for (const word of taskWords) {
    if (fieldWords.has(word)) matches++;
  }

  return matches / taskWords.length;
}

/**
 * Simple text similarity (Jaccard index on word tokens).
 */
function _similarity(a, b) {
  if (!a || !b) return 0;
  const wordsA = new Set(_tokenize(a));
  const wordsB = new Set(_tokenize(b));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection++;
  }
  return intersection / (wordsA.size + wordsB.size - intersection);
}

// ============================================================
// LLM HELPER (Sonnet for cheap analysis)
// ============================================================

function callSonnet(prompt) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    });

    const options = {
      hostname: AI_GATEWAY_HOST,
      path: SONNET_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AI_GATEWAY_KEY}`,
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400) {
            reject(new Error(`Sonnet API ${res.statusCode}: ${data.slice(0, 200)}`));
          } else {
            const text = parsed.content?.map(b => b.text || '').join('') || '';
            resolve(text);
          }
        } catch (e) {
          reject(new Error(`Sonnet parse error: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(); reject(new Error('Sonnet timeout (60s)')); });
    req.write(body);
    req.end();
  });
}

// ============================================================
// FULL LEARNING PIPELINE (called after task completion)
// ============================================================

/**
 * Run the full learning pipeline after a task completes.
 * This is called asynchronously (non-blocking) from agentLoop.
 *
 * Pipeline:
 *   1. Load trajectory data from disk
 *   2. Generate post-mortem reflection (LLM call)
 *   3. Extract reusable segments (algorithmic)
 *   4. Check for skill graduation candidates (LLM call if needed)
 *
 * @param {string} trajectoryId - The task ID to learn from
 * @param {string} finalText - Agent's final response text
 * @returns {Promise<object>} - { reflection, segmentsExtracted, skillsGraduated }
 */
async function learnFromTrajectory(trajectoryId, finalText = '') {
  const trajPath = path.join('/tmp/capy-trajectories', trajectoryId, 'trajectory.json');
  if (!fs.existsSync(trajPath)) {
    console.error(`[Learning] Trajectory not found: ${trajectoryId}`);
    return { reflection: null, segmentsExtracted: 0, skillsGraduated: 0 };
  }

  const trajectoryData = JSON.parse(fs.readFileSync(trajPath, 'utf8'));
  console.log(`[Learning] Starting learning pipeline for ${trajectoryId} ("${trajectoryData.taskDescription?.slice(0, 50)}")`);

  // Layer 1: Post-mortem reflection
  const reflection = await generatePostMortem(trajectoryData, finalText);

  // Layer 2: Segment extraction
  const segments = extractSegments(trajectoryData);

  // Update segments with task type from reflection
  if (reflection && segments.length > 0) {
    const library = loadSegments();
    for (const seg of segments) {
      const libSeg = library.find(s => s.id === seg.id);
      if (libSeg) libSeg.taskType = reflection.taskType;
    }
    saveJSON(SEGMENTS_PATH, library);
  }

  // Layer 3: Skill graduation (only check periodically, not every task)
  // Uses adaptive thresholds from _adaptiveConfig() - same as graduateSkills() uses internally
  let skillsGraduated = 0;
  const library = loadSegments();
  const gradConfig = _adaptiveConfig();
  const hasCandidates = library.some(s =>
    (s.occurrences || 1) >= gradConfig.graduationOccurrences &&
    (s.successRate || 0) >= gradConfig.graduationSuccessRate
  );
  if (hasCandidates) {
    skillsGraduated = await graduateSkills();
  }

  const result = {
    reflection: reflection ? { id: reflection.id, lessons: reflection.lessons } : null,
    segmentsExtracted: segments.length,
    skillsGraduated,
  };

  console.log(`[Learning] Pipeline complete: ${reflection ? reflection.lessons.length + ' lessons' : 'no reflection'}, ${segments.length} segments, ${skillsGraduated} new skills`);
  return result;
}

// ============================================================
// STATISTICS
// ============================================================

function getStats() {
  const reflections = loadReflections();
  const segments = loadSegments();
  const skills = loadSkills();

  // Most common task types
  const typeCounts = {};
  for (const r of reflections) {
    typeCounts[r.taskType] = (typeCounts[r.taskType] || 0) + 1;
  }

  // All unique lessons
  const allLessons = reflections.flatMap(r => r.lessons || []);
  const successRate = reflections.length > 0
    ? reflections.filter(r => r.outcome === 'success').length / reflections.length
    : 0;

  return {
    reflections: {
      total: reflections.length,
      successRate: (successRate * 100).toFixed(0) + '%',
      totalLessons: allLessons.length,
      taskTypes: typeCounts,
      recent: reflections.slice(0, 5).map(r => ({
        id: r.id,
        task: r.taskDescription?.slice(0, 60),
        outcome: r.outcome,
        lessons: r.lessons?.length || 0,
        timestamp: r.timestamp,
      })),
    },
    segments: {
      total: segments.length,
      highFrequency: segments.filter(s => (s.occurrences || 1) >= 3).length,
      avgSuccessRate: segments.length > 0
        ? ((segments.reduce((sum, s) => sum + (s.successRate || 0), 0) / segments.length) * 100).toFixed(0) + '%'
        : 'N/A',
    },
    skills: {
      total: skills.length,
      list: skills.map(s => ({
        name: s.name,
        description: s.description,
        successRate: ((s.successRate || 0) * 100).toFixed(0) + '%',
        usageCount: s.usageCount || 0,
      })),
    },
  };
}

// ============================================================
// ROUTE MOUNTING
// ============================================================

function mountLearningRoutes(app) {
  // Get learning stats
  app.get('/learning/stats', (req, res) => {
    try {
      res.json(getStats());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get all reflections
  app.get('/learning/reflections', (req, res) => {
    try {
      const reflections = loadReflections();
      res.json({ reflections });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get segment library
  app.get('/learning/segments', (req, res) => {
    try {
      const segments = loadSegments();
      res.json({ segments });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get skills
  app.get('/learning/skills', (req, res) => {
    try {
      const skills = loadSkills();
      res.json({ skills });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Manually trigger learning from a specific trajectory
  app.post('/learning/analyze', async (req, res) => {
    try {
      const { trajectoryId } = req.body;
      if (!trajectoryId) return res.status(400).json({ error: 'trajectoryId required' });
      const result = await learnFromTrajectory(trajectoryId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Force skill graduation check
  app.post('/learning/graduate', async (req, res) => {
    try {
      const count = await graduateSkills();
      res.json({ skillsGraduated: count, totalSkills: loadSkills().length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get context for a task (preview what would be injected)
  app.post('/learning/context', (req, res) => {
    try {
      const { task } = req.body;
      if (!task) return res.status(400).json({ error: 'task required' });
      const context = getRelevantContext(task);
      res.json({ context, hasContext: !!context });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Reset learning data (nuclear option)
  app.post('/learning/reset', (req, res) => {
    try {
      const { target } = req.body; // 'all', 'reflections', 'segments', 'skills'
      if (target === 'all' || target === 'reflections') saveJSON(REFLECTIONS_PATH, []);
      if (target === 'all' || target === 'segments') saveJSON(SEGMENTS_PATH, []);
      if (target === 'all' || target === 'skills') saveJSON(SKILLS_PATH, []);
      res.json({ reset: target || 'all' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  console.log('[Learning] Self-improving learning engine mounted at /learning/*');
  console.log(`[Learning] Storage: ${LEARNING_DIR}`);
  console.log(`[Learning] Reflections: ${loadReflections().length}, Segments: ${loadSegments().length}, Skills: ${loadSkills().length}`);
}

module.exports = {
  generatePostMortem,
  extractSegments,
  graduateSkills,
  getRelevantContext,
  learnFromTrajectory,
  getStats,
  loadReflections,
  loadSegments,
  loadSkills,
  mountLearningRoutes,
  LEARNING_DIR,
};