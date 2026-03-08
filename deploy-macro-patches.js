/**
 * Patch script for macro-recorder.js
 * Applies Phase 3+4 integration patches to the existing file.
 *
 * Run on Mac: node deploy-macro-patches.js
 * This reads macro-recorder.js, applies patches, writes back.
 */

const fs = require('fs');
const path = require('path');

const MACRO_FILE = path.join(__dirname, 'modules', 'macro-recorder.js');

let code = fs.readFileSync(MACRO_FILE, 'utf-8');

// ---- PATCH 1: Add require() for new modules after existing requires ----
const requirePatch = `
// Phase 3+4 modules
const { initSearchIndex, indexMacro: fts5Index, removeFromIndex, rebuildIndex, searchFTS5, searchMacrosEnhanced, recordExecution, getRecentMacros, getLastExecutedMacroId } = require('./fts5-search');
const { findElementByVision, getTier3Stats } = require('./vision-fallback');
const { extractVariables, suggestVariables, parameterizeMacro, prepareForReplay } = require('./macro-variables');
const { generateMacroNameLLM } = require('./llm-naming');
`;

// Insert after: const { execSync, exec } = require('child_process');
code = code.replace(
  "const { execSync, exec } = require('child_process');",
  "const { execSync, exec } = require('child_process');\n" + requirePatch
);

// ---- PATCH 2: Add FTS5 indexing in saveManifest ----
const savePatch = `
  // Phase 3: Index in FTS5 search
  try { fts5Index(manifest); } catch(e) { console.warn('[FTS5] Index failed:', e.message); }`;

code = code.replace(
  "function saveManifest(macroId, manifest) {\n  const dir = path.join(MACROS_DIR, macroId);\n  fs.mkdirSync(dir, { recursive: true });\n  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));\n}",
  `function saveManifest(macroId, manifest) {
  const dir = path.join(MACROS_DIR, macroId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));${savePatch}
}`
);

// ---- PATCH 3: Add Tier 3 vision fallback in replay engine ----
// Find the section after Tier 2 miss that falls back to Tier 1
const tier2MissLine = "console.log(`[Replay] Step ${i}: Tier 2 miss (${axResult.method}), falling back to Tier 1 coordinates`);";
const tier3Patch = `console.log(\`[Replay] Step \${i}: Tier 2 miss (\${axResult.method}), trying Tier 3 vision...\`);
        // Tier 3: Claude Vision AI fallback
        const AI_KEY = process.env.AI_GATEWAY_KEY || 'cc00f875633a4dca884e24f5ab6e0106';
        try {
          const visionResult = await findElementByVision(step, macroId, AI_KEY);
          if (visionResult.found) {
            tier = 3;
            targetPos = visionResult.position;
            axResult = visionResult;
            console.log(\`[Replay] Step \${i}: Tier 3 vision -> (\${targetPos.x},\${targetPos.y}) conf=\${visionResult.confidence}\`);
            // Self-healing: update step coordinates
            if (step.position && (Math.abs(step.position.x - targetPos.x) > 5 || Math.abs(step.position.y - targetPos.y) > 5)) {
              if (!step.coordinateHistory) step.coordinateHistory = [];
              step.coordinateHistory.push({ position: { ...step.position }, updatedAt: new Date().toISOString() });
              step.position = { ...targetPos };
              coordinatesUpdated = true;
            }
          } else {
            console.log(\`[Replay] Step \${i}: Tier 3 miss (conf=\${visionResult.confidence}), using Tier 1 coordinates\`);
          }
        } catch(e) { console.warn(\`[Replay] Tier 3 error: \${e.message}\`); }`;

code = code.replace(tier2MissLine, tier3Patch);

// ---- PATCH 4: Add variable extraction after recording stops (in the route handler) ----
// In the /macro/record/stop route, after saveManifest:
const stopSavePattern = "    saveManifest(recording.id, manifest);\n\n    // Reset state\n    isRecording = false;\n    currentRecording = null;\n\n    console.log(`[Macro] Recording stopped:";
const stopPatchReplacement = `    // Phase 4: Extract variables
    const suggestedVars = suggestVariables(manifest);
    if (Object.keys(suggestedVars).length > 0) {
      manifest.suggestedVariables = suggestedVars;
      console.log(\`[Macro] Detected \${Object.keys(suggestedVars).length} variables: \${Object.keys(suggestedVars).join(', ')}\`);
    }

    saveManifest(recording.id, manifest);

    // Phase 4: Try LLM auto-naming (async, non-blocking)
    generateMacroNameLLM(recording.steps).then(llmName => {
      if (llmName && llmName !== manifest.name) {
        manifest.llmName = llmName;
        saveManifest(recording.id, manifest);
        console.log(\`[Macro] LLM name: "\${llmName}"\`);
      }
    }).catch(() => {});

    // Reset state
    isRecording = false;
    currentRecording = null;

    console.log(\`[Macro] Recording stopped:`;

code = code.replace(stopSavePattern, stopPatchReplacement);

// ---- PATCH 5: Also patch the voice integration stopRecording() function ----
const voiceStopPattern = "  saveManifest(recording.id, manifest);\n  isRecording = false;\n  currentRecording = null;\n\n  console.log(`[Macro] Recording stopped via voice:";
const voiceStopReplacement = `  // Phase 4: Extract variables
  const suggestedVarsV = suggestVariables(manifest);
  if (Object.keys(suggestedVarsV).length > 0) {
    manifest.suggestedVariables = suggestedVarsV;
  }

  saveManifest(recording.id, manifest);

  // LLM naming (async, non-blocking)
  generateMacroNameLLM(recording.steps).then(llmName => {
    if (llmName && llmName !== manifest.name) {
      manifest.llmName = llmName;
      saveManifest(recording.id, manifest);
    }
  }).catch(() => {});

  isRecording = false;
  currentRecording = null;

  console.log(\`[Macro] Recording stopped via voice:`;

code = code.replace(voiceStopPattern, voiceStopReplacement);

// ---- PATCH 6: Add execution tracking after replay ----
const replayCompletePattern = "  saveManifest(macroId, manifest);\n\n  const tier2Count";
const replayCompletePatch = `  saveManifest(macroId, manifest);

  // Phase 3+4: Track execution for recency/context ranking
  try { recordExecution(macroId, manifest.name); } catch(e) {}

  const tier2Count`;

code = code.replace(replayCompletePattern, replayCompletePatch);

// ---- PATCH 7: Add new endpoints in mountMacroRecorderRoutes ----
const newEndpoints = `

  // -----------------------------------------------------------
  // PHASE 3+4 ENDPOINTS
  // -----------------------------------------------------------

  // Enhanced search (FTS5 + context ranking)
  app.get('/macro/search/enhanced', (req, res) => {
    const { q, app: currentApp } = req.query;
    if (!q) return res.status(400).json({ error: 'query required (q param)' });
    const results = searchMacrosEnhanced(q, { currentApp }, searchMacros);
    res.json({ query: q, context: { currentApp }, results });
  });

  // Variable endpoints
  app.get('/macro/:id/variables', (req, res) => {
    const manifest = loadManifest(req.params.id);
    if (!manifest) return res.status(404).json({ error: 'Macro not found' });
    const suggested = suggestVariables(manifest);
    const saved = manifest.variables || {};
    res.json({ macroId: req.params.id, suggested, saved });
  });

  app.post('/macro/:id/parameterize', (req, res) => {
    const manifest = loadManifest(req.params.id);
    if (!manifest) return res.status(404).json({ error: 'Macro not found' });
    const { variables: selectedVars } = req.body; // array of var names, or null for all
    const updated = parameterizeMacro(manifest, selectedVars);
    saveManifest(req.params.id, updated);
    res.json({ success: true, variables: updated.variables, parameterizedSteps: updated.steps.length });
  });

  // Replay with variables
  app.post('/macro/replay/:id/vars', async (req, res) => {
    const manifest = loadManifest(req.params.id);
    if (!manifest) return res.status(404).json({ error: 'Macro not found' });
    const { variables: userVars = {}, speedMultiplier } = req.body;
    try {
      // Prepare steps with variable substitution
      const steps = manifest.variables ? prepareForReplay(manifest, userVars) : manifest.steps;
      // Temporarily swap steps for replay
      const origSteps = manifest.steps;
      manifest.steps = steps;
      const result = await replayMacro(req.params.id, { speedMultiplier });
      manifest.steps = origSteps; // restore
      res.json(result);
    } catch(err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Tier 3 stats
  app.get('/macro/tier3/stats', (req, res) => {
    res.json(getTier3Stats());
  });

  // Recent executions
  app.get('/macro/recent', (req, res) => {
    const n = parseInt(req.query.n) || 5;
    res.json({ recent: getRecentMacros(n) });
  });

  // FTS5 index management
  app.post('/macro/index/rebuild', (req, res) => {
    const success = rebuildIndex();
    res.json({ success, message: success ? 'Index rebuilt' : 'Rebuild failed (sqlite3 not available?)' });
  });

  // LLM rename
  app.post('/macro/:id/rename-llm', async (req, res) => {
    const manifest = loadManifest(req.params.id);
    if (!manifest) return res.status(404).json({ error: 'Macro not found' });
    try {
      const name = await generateMacroNameLLM(manifest.steps);
      manifest.llmName = name;
      saveManifest(req.params.id, manifest);
      res.json({ success: true, name });
    } catch(err) {
      res.status(500).json({ error: err.message });
    }
  });
`;

// Insert before: console.log('[MacroRecorder] Routes mounted at /macro/*');
code = code.replace(
  "  console.log('[MacroRecorder] Routes mounted at /macro/*');",
  newEndpoints + "\n  // Init FTS5 index on startup\n  initSearchIndex();\n  rebuildIndex();\n\n  console.log('[MacroRecorder] Routes mounted at /macro/* (Phase 3+4 endpoints active)');"
);

// ---- PATCH 8: Update module exports ----
code = code.replace(
  `module.exports = {
  mountMacroRecorderRoutes,
  handleMacroStream,
  emitMacroEvent,
  setOverlayEmitter,
  // Voice integration
  startRecording,
  stopRecording,
  findAndReplayMacro,
  isCurrentlyRecording,
  searchMacros,
};`,
  `module.exports = {
  mountMacroRecorderRoutes,
  handleMacroStream,
  emitMacroEvent,
  setOverlayEmitter,
  // Voice integration
  startRecording,
  stopRecording,
  findAndReplayMacro,
  isCurrentlyRecording,
  searchMacros,
  // Phase 3+4
  loadManifest,
  replayMacro,
};`
);

// ---- PATCH 9: Forward more event types to overlay ----
code = code.replace(
  "['recording_step', 'replay_progress', 'replay_complete', 'replay_error']",
  "['recording_started', 'recording_step', 'recording_stopped', 'replay_started', 'replay_progress', 'replay_complete', 'replay_error']"
);

// Write the patched file
fs.writeFileSync(MACRO_FILE, code, 'utf-8');
console.log(`[Patch] macro-recorder.js patched (${code.length} bytes, ${code.split('\\n').length} lines)`);
