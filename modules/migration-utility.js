/**
 * Storage Migration Utility
 *
 * One-time migration from temporary storage (/tmp/capy-learning/) to
 * persistent storage (~/.capy-learning/).
 *
 * Migration strategy:
 * 1. Copy-then-verify (not move) to avoid data loss
 * 2. Validate JSON integrity after copy
 * 3. Create new subdirectory structure for Phase 1
 * 4. Keep source files until verification passes
 * 5. Add source tracking to migrated reflections
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ============================================================
// MIGRATION LOGIC
// ============================================================

/**
 * Migrate reflections from old to new storage location.
 * Copy-then-verify strategy for safety.
 *
 * @param {string} sourcePath - Source directory (default /tmp/capy-learning)
 * @param {string} targetPath - Target directory (default ~/.capy-learning)
 * @returns {object} - { success: boolean, migrated: object, errors: array }
 */
function migrateReflections(sourcePath = '/tmp/capy-learning', targetPath = null) {
  if (!targetPath) {
    targetPath = path.join(os.homedir(), '.capy-learning');
  }

  console.log(`[Migration] Starting migration: ${sourcePath} -> ${targetPath}`);

  const results = {
    success: false,
    migrated: {
      reflections: 0,
      segments: 0,
      skills: 0,
      environment: 0,
    },
    errors: [],
  };

  try {
    // Step 1: Create target directory structure
    console.log('[Migration] Creating target directory structure');
    fs.mkdirSync(targetPath, { recursive: true });
    fs.mkdirSync(path.join(targetPath, 'reflections'), { recursive: true });
    fs.mkdirSync(path.join(targetPath, 'reflections', 'real'), { recursive: true });
    fs.mkdirSync(path.join(targetPath, 'reflections', 'synthetic'), { recursive: true });
    fs.mkdirSync(path.join(targetPath, 'reflections', 'her'), { recursive: true });

    // Step 2: Migrate reflections.json
    const reflectionsResult = migrateFile(
      path.join(sourcePath, 'reflections.json'),
      path.join(targetPath, 'reflections.json'),
      (data) => {
        // Add source='real' to all existing reflections
        if (Array.isArray(data)) {
          return data.map(r => ({
            ...r,
            source: r.source || 'real',
            confidence: r.confidence || 1.0,
            sourceId: r.sourceId || r.id,
          }));
        }
        return data;
      }
    );

    if (reflectionsResult.success) {
      results.migrated.reflections = reflectionsResult.count;
      console.log(`[Migration] Reflections: ${reflectionsResult.count} migrated`);
    } else {
      results.errors.push({ file: 'reflections.json', error: reflectionsResult.error });
    }

    // Step 3: Migrate segment_library.json
    const segmentsResult = migrateFile(
      path.join(sourcePath, 'segment_library.json'),
      path.join(targetPath, 'segment_library.json')
    );

    if (segmentsResult.success) {
      results.migrated.segments = segmentsResult.count;
      console.log(`[Migration] Segments: ${segmentsResult.count} migrated`);
    } else if (segmentsResult.error !== 'Source file not found') {
      results.errors.push({ file: 'segment_library.json', error: segmentsResult.error });
    }

    // Step 4: Migrate skills.json
    const skillsResult = migrateFile(
      path.join(sourcePath, 'skills.json'),
      path.join(targetPath, 'skills.json')
    );

    if (skillsResult.success) {
      results.migrated.skills = skillsResult.count;
      console.log(`[Migration] Skills: ${skillsResult.count} migrated`);
    } else if (skillsResult.error !== 'Source file not found') {
      results.errors.push({ file: 'skills.json', error: skillsResult.error });
    }

    // Step 5: Migrate environment.json
    const envResult = migrateFile(
      path.join(sourcePath, 'environment.json'),
      path.join(targetPath, 'environment.json')
    );

    if (envResult.success) {
      results.migrated.environment = 1;
      console.log('[Migration] Environment: migrated');
    } else if (envResult.error !== 'Source file not found') {
      results.errors.push({ file: 'environment.json', error: envResult.error });
    }

    // Step 6: Verify target files
    console.log('[Migration] Verifying target files');
    const verification = verifyMigration(targetPath);

    if (verification.success) {
      results.success = true;
      console.log('[Migration] Verification passed');
      console.log(`[Migration] Total migrated: ${results.migrated.reflections} reflections, ${results.migrated.segments} segments, ${results.migrated.skills} skills`);
    } else {
      results.errors.push({ phase: 'verification', error: verification.error });
      console.error(`[Migration] Verification failed: ${verification.error}`);
    }

    return results;
  } catch (e) {
    console.error(`[Migration] Fatal error: ${e.message}`);
    results.errors.push({ phase: 'migration', error: e.message });
    return results;
  }
}

/**
 * Migrate a single file with optional transformation.
 *
 * @param {string} sourcePath - Source file path
 * @param {string} targetPath - Target file path
 * @param {function} transform - Optional transformation function for JSON data
 * @returns {object} - { success: boolean, count: number, error: string }
 */
function migrateFile(sourcePath, targetPath, transform = null) {
  try {
    if (!fs.existsSync(sourcePath)) {
      return { success: false, count: 0, error: 'Source file not found' };
    }

    // Read source
    const content = fs.readFileSync(sourcePath, 'utf8');
    let data = JSON.parse(content);

    // Apply transformation if provided
    if (transform) {
      data = transform(data);
    }

    // Write to target
    fs.writeFileSync(targetPath, JSON.stringify(data, null, 2));

    // Verify write
    const verifyContent = fs.readFileSync(targetPath, 'utf8');
    const verifyData = JSON.parse(verifyContent);

    const count = Array.isArray(data) ? data.length : 1;

    return { success: true, count, error: null };
  } catch (e) {
    return { success: false, count: 0, error: e.message };
  }
}

/**
 * Verify migration completed successfully.
 *
 * @param {string} targetPath - Target directory to verify
 * @returns {object} - { success: boolean, error: string }
 */
function verifyMigration(targetPath) {
  try {
    // Check directory exists
    if (!fs.existsSync(targetPath)) {
      return { success: false, error: 'Target directory does not exist' };
    }

    // Check subdirectories
    const requiredDirs = [
      'reflections',
      'reflections/real',
      'reflections/synthetic',
      'reflections/her',
    ];

    for (const dir of requiredDirs) {
      const dirPath = path.join(targetPath, dir);
      if (!fs.existsSync(dirPath)) {
        return { success: false, error: `Missing subdirectory: ${dir}` };
      }
    }

    // Check reflections.json is valid
    const reflectionsPath = path.join(targetPath, 'reflections.json');
    if (fs.existsSync(reflectionsPath)) {
      const content = fs.readFileSync(reflectionsPath, 'utf8');
      const data = JSON.parse(content);

      if (!Array.isArray(data)) {
        return { success: false, error: 'reflections.json is not an array' };
      }

      // Verify all reflections have source field
      for (const r of data) {
        if (!r.source) {
          return { success: false, error: 'Reflection missing source field' };
        }
      }
    }

    return { success: true, error: null };
  } catch (e) {
    return { success: false, error: `Verification error: ${e.message}` };
  }
}

/**
 * Check if migration is needed.
 *
 * @returns {object} - { needed: boolean, reason: string, sourcePath: string, targetPath: string }
 */
function checkMigrationNeeded() {
  const sourcePath = '/tmp/capy-learning';
  const targetPath = path.join(os.homedir(), '.capy-learning');

  // Check if source exists
  const sourceExists = fs.existsSync(sourcePath);

  // Check if target already has data
  const targetReflections = path.join(targetPath, 'reflections.json');
  const targetExists = fs.existsSync(targetReflections);

  if (!sourceExists && !targetExists) {
    return {
      needed: false,
      reason: 'No existing data to migrate',
      sourcePath,
      targetPath,
    };
  }

  if (!sourceExists && targetExists) {
    return {
      needed: false,
      reason: 'Already migrated (target exists, source does not)',
      sourcePath,
      targetPath,
    };
  }

  if (sourceExists && !targetExists) {
    return {
      needed: true,
      reason: 'Source data exists, target is empty',
      sourcePath,
      targetPath,
    };
  }

  // Both exist - check which is newer
  try {
    const sourceContent = fs.readFileSync(path.join(sourcePath, 'reflections.json'), 'utf8');
    const sourceData = JSON.parse(sourceContent);
    const targetContent = fs.readFileSync(targetReflections, 'utf8');
    const targetData = JSON.parse(targetContent);

    if (Array.isArray(sourceData) && sourceData.length > targetData.length) {
      return {
        needed: true,
        reason: `Source has more data (${sourceData.length} vs ${targetData.length} reflections)`,
        sourcePath,
        targetPath,
      };
    }

    return {
      needed: false,
      reason: 'Target has equal or more data than source',
      sourcePath,
      targetPath,
    };
  } catch (e) {
    return {
      needed: false,
      reason: `Could not compare: ${e.message}`,
      sourcePath,
      targetPath,
    };
  }
}

/**
 * Get migration status and statistics.
 *
 * @returns {object} - Status information
 */
function getMigrationStatus() {
  const sourcePath = '/tmp/capy-learning';
  const targetPath = path.join(os.homedir(), '.capy-learning');

  const status = {
    sourcePath,
    targetPath,
    sourceExists: fs.existsSync(sourcePath),
    targetExists: fs.existsSync(targetPath),
    source: { reflections: 0, segments: 0, skills: 0 },
    target: { reflections: 0, segments: 0, skills: 0 },
  };

  // Count source files
  try {
    const sourceReflections = path.join(sourcePath, 'reflections.json');
    if (fs.existsSync(sourceReflections)) {
      const data = JSON.parse(fs.readFileSync(sourceReflections, 'utf8'));
      status.source.reflections = Array.isArray(data) ? data.length : 0;
    }

    const sourceSegments = path.join(sourcePath, 'segment_library.json');
    if (fs.existsSync(sourceSegments)) {
      const data = JSON.parse(fs.readFileSync(sourceSegments, 'utf8'));
      status.source.segments = Array.isArray(data) ? data.length : 0;
    }

    const sourceSkills = path.join(sourcePath, 'skills.json');
    if (fs.existsSync(sourceSkills)) {
      const data = JSON.parse(fs.readFileSync(sourceSkills, 'utf8'));
      status.source.skills = Array.isArray(data) ? data.length : 0;
    }
  } catch (e) {
    status.sourceError = e.message;
  }

  // Count target files
  try {
    const targetReflections = path.join(targetPath, 'reflections.json');
    if (fs.existsSync(targetReflections)) {
      const data = JSON.parse(fs.readFileSync(targetReflections, 'utf8'));
      status.target.reflections = Array.isArray(data) ? data.length : 0;
    }

    const targetSegments = path.join(targetPath, 'segment_library.json');
    if (fs.existsSync(targetSegments)) {
      const data = JSON.parse(fs.readFileSync(targetSegments, 'utf8'));
      status.target.segments = Array.isArray(data) ? data.length : 0;
    }

    const targetSkills = path.join(targetPath, 'skills.json');
    if (fs.existsSync(targetSkills)) {
      const data = JSON.parse(fs.readFileSync(targetSkills, 'utf8'));
      status.target.skills = Array.isArray(data) ? data.length : 0;
    }
  } catch (e) {
    status.targetError = e.message;
  }

  return status;
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  migrateReflections,
  checkMigrationNeeded,
  getMigrationStatus,
  verifyMigration,
};
