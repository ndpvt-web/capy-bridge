/**
 * Xcode Automation Module - Native App Build Pipeline for Jarvis Brain
 *
 * Provides programmatic control over Xcode CLI toolchain:
 * - Project scaffolding (SPM Package.swift or manual Sources/ layout)
 * - Multi-file Swift compilation (swiftc) with .app bundle creation
 * - xcodebuild for SPM projects targeting iOS/macOS
 * - Swift compiler error parsing into structured diagnostics
 * - iOS Simulator lifecycle management (list, boot, install, launch)
 * - Ad-hoc code signing for local development
 *
 * Axioms (verified ground truths):
 * - Xcode 26.3, Swift 6.2.4, macOS 26.2, Apple M1 8GB
 * - 0 code signing identities -> ad-hoc signing only (codesign --force --sign -)
 * - SDKs: macOS 26.2, iOS 26.2, iOS Simulator 26.2, visionOS 26.2
 * - Simulators: iPhone 17 Pro/Pro Max/Air/17/16e, iPads (iOS 26.3)
 * - SPM (Package.swift) is text-based and AI-editable
 * - swiftc works for simple multi-file macOS apps
 * - xcodebuild needed for iOS simulator deployment
 * - All commands execute on Mac via child_process
 *
 * @module xcode-automation
 */

const { exec, execFile } = require('child_process');
const path = require('path');
const fs = require('fs').promises;
const { promisify } = require('util');

const execAsync = promisify(exec);

// ============================================================================
// CONSTANTS
// ============================================================================

const DEFAULT_PROJECT_ROOT = '~/capy-bridge';
const BUILD_TIMEOUT = 120000;    // 2 min for builds
const SIMULATOR_TIMEOUT = 30000; // 30s for simulator ops
const DEFAULT_MACOS_TARGET = 'arm64-apple-macosx14.0';
const DEFAULT_IOS_TARGET = 'arm64-apple-ios17.0-simulator';
const DEFAULT_SWIFT_VERSION = '5';

// Standard frameworks per platform
const PLATFORM_FRAMEWORKS = {
  macos: ['SwiftUI', 'AppKit', 'Foundation'],
  ios: ['SwiftUI', 'UIKit', 'Foundation'],
};

// ============================================================================
// ERROR PARSER
// ============================================================================

/**
 * Parse Swift compiler output into structured diagnostics.
 * Handles swiftc and xcodebuild error/warning formats.
 *
 * Swift error format: /path/to/file.swift:LINE:COL: error: message
 * xcodebuild adds:   /path/to/file.swift:LINE:COL: note: ...
 */
function parseSwiftDiagnostics(output) {
  const diagnostics = [];
  const lines = output.split('\n');

  // Swift diagnostic pattern: file:line:col: severity: message
  const diagnosticPattern = /^(.+\.swift):(\d+):(\d+):\s*(error|warning|note):\s*(.+)$/;
  // Linker error pattern
  const linkerPattern = /^(ld|clang):\s*(error|warning):\s*(.+)$/;
  // xcodebuild error pattern
  const xcodebuildPattern = /^error:\s*(.+)$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    let match = line.match(diagnosticPattern);
    if (match) {
      diagnostics.push({
        file: match[1],
        line: parseInt(match[2], 10),
        column: parseInt(match[3], 10),
        severity: match[4],
        message: match[5],
        raw: line,
      });
      continue;
    }

    match = line.match(linkerPattern);
    if (match) {
      diagnostics.push({
        file: null,
        line: null,
        column: null,
        severity: match[2],
        message: `[linker] ${match[3]}`,
        raw: line,
      });
      continue;
    }

    match = line.match(xcodebuildPattern);
    if (match) {
      diagnostics.push({
        file: null,
        line: null,
        column: null,
        severity: 'error',
        message: match[1],
        raw: line,
      });
    }
  }

  return diagnostics;
}

/**
 * Summarize diagnostics into a concise report for the AI brain.
 */
function summarizeDiagnostics(diagnostics) {
  const errors = diagnostics.filter(d => d.severity === 'error');
  const warnings = diagnostics.filter(d => d.severity === 'warning');

  if (errors.length === 0 && warnings.length === 0) {
    return { error_count: 0, warning_count: 0, summary: 'Clean build', details: [] };
  }

  // Group errors by file
  const byFile = {};
  for (const d of errors) {
    const key = d.file || '<linker>';
    if (!byFile[key]) byFile[key] = [];
    byFile[key].push(d);
  }

  const details = Object.entries(byFile).map(([file, errs]) => ({
    file,
    errors: errs.map(e => ({
      line: e.line,
      column: e.column,
      message: e.message,
    })),
  }));

  return {
    error_count: errors.length,
    warning_count: warnings.length,
    summary: `${errors.length} error(s), ${warnings.length} warning(s)`,
    details,
    first_error: errors[0] || null,
  };
}

// ============================================================================
// COMMAND EXECUTION
// ============================================================================

/**
 * Execute a shell command with timeout and structured output.
 */
async function runCommand(command, options = {}) {
  const timeout = options.timeout || BUILD_TIMEOUT;
  const cwd = options.cwd || undefined;

  try {
    const { stdout, stderr } = await execAsync(command, {
      timeout,
      cwd,
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large build output
      env: { ...process.env, ...options.env },
    });

    return {
      success: true,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      exit_code: 0,
    };
  } catch (err) {
    return {
      success: false,
      stdout: (err.stdout || '').trim(),
      stderr: (err.stderr || '').trim(),
      exit_code: err.code || 1,
      error: err.message,
    };
  }
}

// ============================================================================
// PROJECT SCAFFOLDING
// ============================================================================

/**
 * Generate a Package.swift for SPM projects.
 */
function generatePackageSwift(config) {
  const {
    name,
    platforms = [],
    dependencies = [],
    swift_tools_version = '5.9',
  } = config;

  const platformStr = platforms.length > 0
    ? `\n  platforms: [\n    ${platforms.map(p => `.${p.name}(.v${p.version})`).join(',\n    ')}\n  ],`
    : '';

  const depsStr = dependencies.length > 0
    ? `\n  dependencies: [\n    ${dependencies.map(d => `.package(url: "${d.url}", from: "${d.version}")`).join(',\n    ')}\n  ],`
    : '';

  const targetDeps = dependencies.map(d => `"${d.name}"`).join(', ');
  const targetDepsStr = targetDeps ? `,\n      dependencies: [${targetDeps}]` : '';

  return `// swift-tools-version:${swift_tools_version}
import PackageDescription

let package = Package(
  name: "${name}",${platformStr}${depsStr}
  targets: [
    .executableTarget(
      name: "${name}",
      path: "Sources"${targetDepsStr}
    ),
  ]
)
`;
}

/**
 * Generate Info.plist for .app bundles.
 */
function generateInfoPlist(config) {
  const {
    name,
    bundle_id = `com.capy.${name.toLowerCase()}`,
    version = '1.0',
    lsUIElement = true, // true = no dock icon (agent/menu bar app)
  } = config;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${name}</string>
  <key>CFBundleDisplayName</key>
  <string>${name}</string>
  <key>CFBundleIdentifier</key>
  <string>${bundle_id}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleExecutable</key>
  <string>${name}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <${lsUIElement}/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
</dict>
</plist>`;
}

/**
 * Generate a minimal SwiftUI app entry point.
 */
function generateAppEntryPoint(name, platform = 'macos') {
  if (platform === 'ios') {
    return `import SwiftUI

@main
struct ${name}App: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    var body: some View {
        VStack {
            Text("${name}")
                .font(.largeTitle)
                .padding()
            Text("Built by Jarvis")
                .foregroundColor(.secondary)
        }
        .padding()
    }
}
`;
  }

  // macOS with NSApplicationDelegateAdaptor for menu bar / floating panels
  return `import SwiftUI
import AppKit

@main
struct ${name}App: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}

class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let contentView = ContentView()

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.center()
        window.title = "${name}"
        window.contentView = NSHostingView(rootView: contentView)
        window.makeKeyAndOrderFront(nil)

        self.window = window
    }
}

struct ContentView: View {
    var body: some View {
        VStack {
            Text("${name}")
                .font(.largeTitle)
                .padding()
            Text("Built by Jarvis")
                .foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding()
    }
}
`;
}

// ============================================================================
// BUILD STRATEGIES
// ============================================================================

/**
 * Build using swiftc multi-file compilation (for simple macOS apps).
 * This is the pattern used by CapyOverlay V2.
 */
async function buildWithSwiftc(config) {
  const {
    project_dir,
    output_name,
    target = DEFAULT_MACOS_TARGET,
    swift_version = DEFAULT_SWIFT_VERSION,
    frameworks = PLATFORM_FRAMEWORKS.macos,
    extra_flags = [],
    create_bundle = true,
  } = config;

  // Step 1: Find all Swift files
  const findResult = await runCommand(
    `find "${project_dir}/Sources" -name "*.swift" -type f`,
    { timeout: 10000 }
  );

  if (!findResult.success || !findResult.stdout) {
    return {
      success: false,
      error: 'No Swift source files found in Sources/',
      diagnostics: { error_count: 1, warning_count: 0, summary: 'No source files', details: [] },
    };
  }

  const swiftFiles = findResult.stdout.split('\n').filter(Boolean);
  const buildDir = `${project_dir}/build`;

  // Step 2: Create build directory
  await runCommand(`mkdir -p "${buildDir}"`);

  // Step 3: Compile with swiftc
  const frameworkFlags = frameworks.map(f => `-framework ${f}`).join(' ');
  const fileList = swiftFiles.map(f => `"${f}"`).join(' ');

  const compileCmd = [
    'swiftc',
    `-o "${buildDir}/${output_name}"`,
    `-target ${target}`,
    `-sdk "$(xcrun --show-sdk-path)"`,
    `-swift-version ${swift_version}`,
    frameworkFlags,
    '-O', // Optimize
    ...extra_flags,
    fileList,
  ].join(' \\\n  ');

  console.log(`[xcode] Building ${swiftFiles.length} Swift files -> ${output_name}`);

  const buildResult = await runCommand(compileCmd, {
    cwd: project_dir,
    timeout: BUILD_TIMEOUT,
  });

  // Step 4: Parse diagnostics
  const rawOutput = `${buildResult.stdout}\n${buildResult.stderr}`;
  const diagnostics = parseSwiftDiagnostics(rawOutput);
  const summary = summarizeDiagnostics(diagnostics);

  if (!buildResult.success) {
    return {
      success: false,
      error: `Build failed: ${summary.summary}`,
      diagnostics: summary,
      raw_output: rawOutput.substring(0, 5000), // Truncate for AI context
      build_command: compileCmd,
    };
  }

  // Step 5: Create .app bundle if requested
  let bundlePath = null;
  if (create_bundle) {
    const appBundle = `${buildDir}/${output_name}.app`;
    const bundleResult = await createAppBundle({
      build_dir: buildDir,
      binary_name: output_name,
      app_bundle: appBundle,
      project_dir,
    });

    if (bundleResult.success) {
      bundlePath = appBundle;
    } else {
      return {
        success: false,
        error: `Build succeeded but bundle creation failed: ${bundleResult.error}`,
        binary_path: `${buildDir}/${output_name}`,
        diagnostics: summary,
      };
    }
  }

  return {
    success: true,
    binary_path: `${buildDir}/${output_name}`,
    bundle_path: bundlePath,
    diagnostics: summary,
    file_count: swiftFiles.length,
    build_command: compileCmd,
  };
}

/**
 * Build using xcodebuild with SPM (for iOS/macOS SPM projects).
 */
async function buildWithXcodebuild(config) {
  const {
    project_dir,
    scheme,
    platform = 'macos',
    destination = null,
    configuration = 'Debug',
    extra_args = [],
  } = config;

  let destStr;
  if (destination) {
    destStr = destination;
  } else if (platform === 'ios-simulator') {
    destStr = 'platform=iOS Simulator,name=iPhone 17 Pro';
  } else {
    destStr = 'platform=macOS';
  }

  const cmd = [
    'xcodebuild',
    scheme ? `-scheme "${scheme}"` : '',
    `-configuration ${configuration}`,
    `-destination "${destStr}"`,
    '-derivedDataPath build/DerivedData',
    ...extra_args,
    'build',
    '2>&1', // Capture stderr in stdout for unified parsing
  ].filter(Boolean).join(' ');

  console.log(`[xcode] xcodebuild: ${platform} / ${configuration}`);

  const result = await runCommand(cmd, {
    cwd: project_dir,
    timeout: BUILD_TIMEOUT,
  });

  const rawOutput = `${result.stdout}\n${result.stderr}`;
  const diagnostics = parseSwiftDiagnostics(rawOutput);
  const summary = summarizeDiagnostics(diagnostics);

  // Extract build product path
  let productPath = null;
  const productMatch = rawOutput.match(/Build\/Products\/[^\s]+\.app/);
  if (productMatch) {
    productPath = `${project_dir}/build/DerivedData/${productMatch[0]}`;
  }

  return {
    success: result.success,
    error: result.success ? null : `Build failed: ${summary.summary}`,
    diagnostics: summary,
    product_path: productPath,
    raw_output: rawOutput.substring(0, 5000),
    build_command: cmd,
  };
}

/**
 * Create a .app bundle from a compiled binary.
 */
async function createAppBundle(config) {
  const { build_dir, binary_name, app_bundle, project_dir } = config;

  try {
    const contentsDir = `${app_bundle}/Contents`;
    const macosDir = `${contentsDir}/MacOS`;
    const resourcesDir = `${contentsDir}/Resources`;

    // Create bundle structure
    await runCommand(`mkdir -p "${macosDir}" "${resourcesDir}"`);

    // Copy binary
    await runCommand(`cp "${build_dir}/${binary_name}" "${macosDir}/${binary_name}"`);

    // Copy or generate Info.plist
    const existingPlist = `${project_dir}/Resources/Info.plist`;
    const plistCheck = await runCommand(`test -f "${existingPlist}" && echo "exists"`, { timeout: 5000 });

    if (plistCheck.stdout.includes('exists')) {
      await runCommand(`cp "${existingPlist}" "${contentsDir}/Info.plist"`);
    } else {
      // Generate a minimal Info.plist
      const plist = generateInfoPlist({ name: binary_name });
      const tmpPlist = `/tmp/capy-${binary_name}-Info.plist`;
      await fs.writeFile(tmpPlist, plist);
      await runCommand(`cp "${tmpPlist}" "${contentsDir}/Info.plist"`);
    }

    // Ad-hoc code signing
    const signResult = await runCommand(`codesign --force --sign - "${app_bundle}"`, { timeout: 15000 });

    if (!signResult.success) {
      return { success: false, error: `Code signing failed: ${signResult.stderr}` };
    }

    return { success: true, bundle_path: app_bundle };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ============================================================================
// SIMULATOR MANAGEMENT
// ============================================================================

/**
 * List available iOS simulators with their states.
 */
async function listSimulators() {
  const result = await runCommand('xcrun simctl list devices available --json', {
    timeout: SIMULATOR_TIMEOUT,
  });

  if (!result.success) {
    return { success: false, error: result.stderr, simulators: [] };
  }

  try {
    const data = JSON.parse(result.stdout);
    const simulators = [];

    for (const [runtime, devices] of Object.entries(data.devices || {})) {
      for (const device of devices) {
        simulators.push({
          name: device.name,
          udid: device.udid,
          state: device.state,
          runtime: runtime.replace('com.apple.CoreSimulator.SimRuntime.', ''),
          is_available: device.isAvailable,
        });
      }
    }

    return { success: true, simulators };
  } catch (err) {
    return { success: false, error: `Failed to parse simulator list: ${err.message}`, simulators: [] };
  }
}

/**
 * Boot a simulator by name or UDID.
 */
async function bootSimulator(identifier) {
  // First check if already booted
  const listResult = await listSimulators();
  if (listResult.success) {
    const sim = listResult.simulators.find(
      s => s.name === identifier || s.udid === identifier
    );
    if (sim && sim.state === 'Booted') {
      return { success: true, message: `Simulator "${sim.name}" is already booted`, udid: sim.udid };
    }
  }

  const result = await runCommand(`xcrun simctl boot "${identifier}"`, {
    timeout: SIMULATOR_TIMEOUT,
  });

  if (!result.success && !result.stderr.includes('already booted')) {
    return { success: false, error: result.stderr };
  }

  return {
    success: true,
    message: `Simulator "${identifier}" booted`,
    udid: identifier,
  };
}

/**
 * Install an app on a booted simulator.
 */
async function installOnSimulator(simulatorId, appPath) {
  const result = await runCommand(
    `xcrun simctl install "${simulatorId}" "${appPath}"`,
    { timeout: SIMULATOR_TIMEOUT }
  );

  if (!result.success) {
    return { success: false, error: result.stderr };
  }

  return { success: true, message: `App installed on simulator ${simulatorId}` };
}

/**
 * Launch an app on a booted simulator.
 */
async function launchOnSimulator(simulatorId, bundleId) {
  const result = await runCommand(
    `xcrun simctl launch "${simulatorId}" "${bundleId}"`,
    { timeout: SIMULATOR_TIMEOUT }
  );

  if (!result.success) {
    return { success: false, error: result.stderr };
  }

  // Extract PID if available
  const pidMatch = result.stdout.match(/(\d+)/);
  const pid = pidMatch ? parseInt(pidMatch[1], 10) : null;

  return { success: true, message: `App launched on simulator`, pid };
}

/**
 * Take a screenshot of a booted simulator.
 */
async function screenshotSimulator(simulatorId, outputPath) {
  const savePath = outputPath || `/tmp/capy-sim-screenshot-${Date.now()}.png`;

  const result = await runCommand(
    `xcrun simctl io "${simulatorId}" screenshot "${savePath}"`,
    { timeout: SIMULATOR_TIMEOUT }
  );

  if (!result.success) {
    return { success: false, error: result.stderr };
  }

  return { success: true, path: savePath };
}

/**
 * Open the Simulator.app GUI.
 */
async function openSimulatorApp() {
  const result = await runCommand('open -a Simulator', { timeout: SIMULATOR_TIMEOUT });
  return { success: result.success, error: result.success ? null : result.stderr };
}

// ============================================================================
// EXPRESS ROUTES
// ============================================================================

/**
 * Mount Xcode automation routes on an Express app.
 *
 * @param {Express} app - Express application
 */
function mountXcodeRoutes(app) {
  /**
   * POST /xcode/project/create - Create a new Swift project
   *
   * Body: {
   *   name: string,           // Project name (e.g., "MyApp")
   *   path: string,           // Base directory (e.g., "~/capy-bridge/MyApp")
   *   platform: 'macos' | 'ios', // Target platform
   *   template: 'swiftui' | 'cli' | 'menubar', // App template
   *   use_spm: boolean,       // Use Package.swift (true) or manual swiftc (false)
   *   frameworks: string[],   // Additional frameworks (e.g., ["CoreAudio", "ScreenCaptureKit"])
   *   dependencies: [{url, name, version}], // SPM dependencies
   * }
   */
  app.post('/xcode/project/create', async (req, res) => {
    try {
      const {
        name,
        path: projectPath,
        platform = 'macos',
        template = 'swiftui',
        use_spm = false,
        frameworks = [],
        dependencies = [],
      } = req.body;

      if (!name || !projectPath) {
        return res.status(400).json({ success: false, error: 'Missing required fields: name, path' });
      }

      const resolvedPath = projectPath.replace(/^~/, process.env.HOME || '/Users/nivesh');

      // Create directory structure
      await runCommand(`mkdir -p "${resolvedPath}/Sources" "${resolvedPath}/Resources"`);

      const filesCreated = [];

      // Generate Package.swift if using SPM
      if (use_spm) {
        const platformConfig = platform === 'ios'
          ? [{ name: 'iOS', version: '17' }]
          : [{ name: 'macOS', version: '14' }];

        const packageSwift = generatePackageSwift({
          name,
          platforms: platformConfig,
          dependencies,
        });
        const pkgPath = `${resolvedPath}/Package.swift`;
        await fs.writeFile(pkgPath, packageSwift);
        filesCreated.push('Package.swift');
      }

      // Generate entry point
      const entryPoint = generateAppEntryPoint(name, platform);
      const appSwiftName = template === 'cli' ? 'main.swift' : `${name}App.swift`;
      const appSwiftPath = `${resolvedPath}/Sources/${appSwiftName}`;
      await fs.writeFile(appSwiftPath, entryPoint);
      filesCreated.push(`Sources/${appSwiftName}`);

      // Generate Info.plist
      const infoPlist = generateInfoPlist({
        name,
        lsUIElement: template === 'menubar',
      });
      const plistPath = `${resolvedPath}/Resources/Info.plist`;
      await fs.writeFile(plistPath, infoPlist);
      filesCreated.push('Resources/Info.plist');

      // Generate build.sh for swiftc projects
      if (!use_spm) {
        const allFrameworks = [...PLATFORM_FRAMEWORKS[platform] || PLATFORM_FRAMEWORKS.macos, ...frameworks];
        const fwFlags = allFrameworks.map(f => `-framework ${f}`).join(' \\\n    ');
        const target = platform === 'ios' ? DEFAULT_IOS_TARGET : DEFAULT_MACOS_TARGET;

        const buildScript = `#!/bin/bash
set -e

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$PROJECT_DIR/build"
APP_NAME="${name}"

echo "[build] Compiling $APP_NAME..."

mkdir -p "$BUILD_DIR"

# Find all Swift source files
SWIFT_FILES=$(find "$PROJECT_DIR/Sources" -name "*.swift" -type f)
FILE_COUNT=$(echo "$SWIFT_FILES" | wc -l | tr -d ' ')

echo "[build] Found $FILE_COUNT Swift files"

# Compile
swiftc \\
    -o "$BUILD_DIR/$APP_NAME" \\
    -target ${target} \\
    -sdk "$(xcrun --show-sdk-path)" \\
    -swift-version ${DEFAULT_SWIFT_VERSION} \\
    ${fwFlags} \\
    -O \\
    $SWIFT_FILES

echo "[build] Compilation successful"

# Create .app bundle
APP_BUNDLE="$BUILD_DIR/$APP_NAME.app"
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS"
mkdir -p "$APP_BUNDLE/Contents/Resources"

cp "$BUILD_DIR/$APP_NAME" "$APP_BUNDLE/Contents/MacOS/$APP_NAME"

if [ -f "$PROJECT_DIR/Resources/Info.plist" ]; then
    cp "$PROJECT_DIR/Resources/Info.plist" "$APP_BUNDLE/Contents/Info.plist"
fi

# Ad-hoc sign
codesign --force --sign - "$APP_BUNDLE"

echo "[build] Bundle created: $APP_BUNDLE"
echo "[build] Done!"
`;
        const buildPath = `${resolvedPath}/build.sh`;
        await fs.writeFile(buildPath, buildScript, { mode: 0o755 });
        filesCreated.push('build.sh');
      }

      res.json({
        success: true,
        project_dir: resolvedPath,
        platform,
        template,
        use_spm,
        files_created: filesCreated,
        next_steps: use_spm
          ? `cd ${resolvedPath} && swift build`
          : `cd ${resolvedPath} && bash build.sh`,
      });
    } catch (err) {
      console.error('[xcode] Project creation error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/build - Build a Swift project
   *
   * Body: {
   *   project_dir: string,    // Path to project root
   *   strategy: 'swiftc' | 'xcodebuild' | 'auto', // Build strategy
   *   output_name: string,    // Binary/app name (swiftc mode)
   *   platform: 'macos' | 'ios-simulator',
   *   target: string,         // Compile target (e.g., arm64-apple-macosx14.0)
   *   frameworks: string[],   // Frameworks to link
   *   configuration: 'Debug' | 'Release',
   *   create_bundle: boolean, // Create .app bundle (swiftc mode)
   *   extra_flags: string[],  // Additional compiler flags
   * }
   */
  app.post('/xcode/build', async (req, res) => {
    try {
      const {
        project_dir,
        strategy = 'auto',
        output_name,
        platform = 'macos',
        target,
        frameworks,
        configuration = 'Debug',
        create_bundle = true,
        extra_flags = [],
      } = req.body;

      if (!project_dir) {
        return res.status(400).json({ success: false, error: 'Missing required field: project_dir' });
      }

      const resolvedDir = project_dir.replace(/^~/, process.env.HOME || '/Users/nivesh');

      // Auto-detect strategy
      let buildStrategy = strategy;
      if (buildStrategy === 'auto') {
        const packageCheck = await runCommand(`test -f "${resolvedDir}/Package.swift" && echo "spm"`, { timeout: 5000 });
        buildStrategy = packageCheck.stdout.includes('spm') ? 'xcodebuild' : 'swiftc';
      }

      console.log(`[xcode] Build strategy: ${buildStrategy} for ${resolvedDir}`);

      let result;
      if (buildStrategy === 'swiftc') {
        const name = output_name || path.basename(resolvedDir);
        result = await buildWithSwiftc({
          project_dir: resolvedDir,
          output_name: name,
          target: target || DEFAULT_MACOS_TARGET,
          swift_version: DEFAULT_SWIFT_VERSION,
          frameworks: frameworks || PLATFORM_FRAMEWORKS[platform] || PLATFORM_FRAMEWORKS.macos,
          extra_flags,
          create_bundle,
        });
      } else {
        const scheme = output_name || path.basename(resolvedDir);
        result = await buildWithXcodebuild({
          project_dir: resolvedDir,
          scheme,
          platform,
          configuration,
          extra_args: extra_flags,
        });
      }

      res.json(result);
    } catch (err) {
      console.error('[xcode] Build error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/simulator/list - List available simulators
   */
  app.post('/xcode/simulator/list', async (req, res) => {
    try {
      const result = await listSimulators();

      // Optionally filter by platform/state
      const { platform, state } = req.body || {};
      let filtered = result.simulators;

      if (platform) {
        filtered = filtered.filter(s => s.runtime.toLowerCase().includes(platform.toLowerCase()));
      }
      if (state) {
        filtered = filtered.filter(s => s.state.toLowerCase() === state.toLowerCase());
      }

      res.json({
        success: result.success,
        error: result.error,
        count: filtered.length,
        simulators: filtered,
      });
    } catch (err) {
      console.error('[xcode] Simulator list error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/simulator/boot - Boot a simulator
   *
   * Body: { simulator: string } // Name or UDID
   */
  app.post('/xcode/simulator/boot', async (req, res) => {
    try {
      const { simulator } = req.body;
      if (!simulator) {
        return res.status(400).json({ success: false, error: 'Missing required field: simulator' });
      }

      const result = await bootSimulator(simulator);
      res.json(result);
    } catch (err) {
      console.error('[xcode] Simulator boot error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/simulator/install - Install app on simulator
   *
   * Body: { simulator: string, app_path: string }
   */
  app.post('/xcode/simulator/install', async (req, res) => {
    try {
      const { simulator, app_path } = req.body;
      if (!simulator || !app_path) {
        return res.status(400).json({ success: false, error: 'Missing required fields: simulator, app_path' });
      }

      const result = await installOnSimulator(simulator, app_path);
      res.json(result);
    } catch (err) {
      console.error('[xcode] Simulator install error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/simulator/launch - Launch app on simulator
   *
   * Body: { simulator: string, bundle_id: string }
   */
  app.post('/xcode/simulator/launch', async (req, res) => {
    try {
      const { simulator, bundle_id } = req.body;
      if (!simulator || !bundle_id) {
        return res.status(400).json({ success: false, error: 'Missing required fields: simulator, bundle_id' });
      }

      const result = await launchOnSimulator(simulator, bundle_id);
      res.json(result);
    } catch (err) {
      console.error('[xcode] Simulator launch error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/simulator/screenshot - Screenshot a simulator
   *
   * Body: { simulator: string, output_path?: string }
   */
  app.post('/xcode/simulator/screenshot', async (req, res) => {
    try {
      const { simulator, output_path } = req.body;
      if (!simulator) {
        return res.status(400).json({ success: false, error: 'Missing required field: simulator' });
      }

      const result = await screenshotSimulator(simulator, output_path);
      res.json(result);
    } catch (err) {
      console.error('[xcode] Simulator screenshot error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/deploy - Full deploy pipeline: build + bundle + (optional simulator install)
   *
   * Body: {
   *   project_dir: string,
   *   output_name: string,
   *   platform: 'macos' | 'ios-simulator',
   *   simulator?: string,     // If set, installs + launches on simulator
   *   bundle_id?: string,     // Required for simulator launch
   *   launch_args?: string[], // CLI args for the app
   *   frameworks?: string[],
   * }
   */
  app.post('/xcode/deploy', async (req, res) => {
    try {
      const {
        project_dir,
        output_name,
        platform = 'macos',
        simulator,
        bundle_id,
        launch_args = [],
        frameworks,
      } = req.body;

      if (!project_dir) {
        return res.status(400).json({ success: false, error: 'Missing required field: project_dir' });
      }

      const resolvedDir = project_dir.replace(/^~/, process.env.HOME || '/Users/nivesh');
      const name = output_name || path.basename(resolvedDir);
      const steps = [];

      // Step 1: Build
      console.log(`[xcode] Deploy pipeline: building ${name}...`);

      let buildResult;
      const packageCheck = await runCommand(`test -f "${resolvedDir}/Package.swift" && echo "spm"`, { timeout: 5000 });
      const useSpm = packageCheck.stdout.includes('spm');

      if (useSpm) {
        buildResult = await buildWithXcodebuild({
          project_dir: resolvedDir,
          scheme: name,
          platform: platform === 'ios-simulator' ? 'ios-simulator' : 'macos',
        });
      } else {
        buildResult = await buildWithSwiftc({
          project_dir: resolvedDir,
          output_name: name,
          frameworks: frameworks || PLATFORM_FRAMEWORKS[platform === 'ios-simulator' ? 'ios' : 'macos'],
          create_bundle: true,
        });
      }

      steps.push({
        step: 'build',
        success: buildResult.success,
        details: buildResult.diagnostics,
      });

      if (!buildResult.success) {
        return res.json({
          success: false,
          error: `Build failed: ${buildResult.diagnostics?.summary || 'Unknown error'}`,
          steps,
          diagnostics: buildResult.diagnostics,
          raw_output: buildResult.raw_output,
        });
      }

      const appPath = buildResult.bundle_path || buildResult.product_path;

      // Step 2: Deploy to simulator (if requested)
      if (simulator && platform === 'ios-simulator') {
        // Boot simulator
        const bootResult = await bootSimulator(simulator);
        steps.push({ step: 'boot_simulator', success: bootResult.success, details: bootResult });

        if (!bootResult.success) {
          return res.json({
            success: false,
            error: `Failed to boot simulator: ${bootResult.error}`,
            steps,
            bundle_path: appPath,
          });
        }

        // Install
        if (appPath) {
          const installResult = await installOnSimulator(simulator, appPath);
          steps.push({ step: 'install', success: installResult.success, details: installResult });

          if (!installResult.success) {
            return res.json({
              success: false,
              error: `Failed to install app: ${installResult.error}`,
              steps,
              bundle_path: appPath,
            });
          }

          // Launch
          if (bundle_id) {
            const launchResult = await launchOnSimulator(simulator, bundle_id);
            steps.push({ step: 'launch', success: launchResult.success, details: launchResult });
          }
        }
      }

      // Step 3: Launch macOS app (if macOS platform)
      if (platform === 'macos' && appPath) {
        const argsStr = launch_args.length > 0 ? ` --args ${launch_args.join(' ')}` : '';
        const launchResult = await runCommand(`open "${appPath}"${argsStr}`, { timeout: 15000 });
        steps.push({
          step: 'launch',
          success: launchResult.success,
          details: { message: launchResult.success ? 'App launched' : launchResult.stderr },
        });
      }

      res.json({
        success: true,
        bundle_path: appPath,
        binary_path: buildResult.binary_path,
        diagnostics: buildResult.diagnostics,
        steps,
      });
    } catch (err) {
      console.error('[xcode] Deploy error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /xcode/errors/parse - Parse raw build output into structured diagnostics
   *
   * Body: { output: string }
   */
  app.post('/xcode/errors/parse', async (req, res) => {
    try {
      const { output } = req.body;
      if (!output) {
        return res.status(400).json({ success: false, error: 'Missing required field: output' });
      }

      const diagnostics = parseSwiftDiagnostics(output);
      const summary = summarizeDiagnostics(diagnostics);

      res.json({ success: true, ...summary, all_diagnostics: diagnostics });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * GET /xcode/health - Xcode toolchain health check
   */
  app.get('/xcode/health', async (req, res) => {
    try {
      const [xcodeVersion, swiftVersion, sdks, simulators] = await Promise.all([
        runCommand('xcodebuild -version 2>/dev/null | head -1', { timeout: 10000 }),
        runCommand('swift --version 2>/dev/null | head -1', { timeout: 10000 }),
        runCommand('xcodebuild -showsdks 2>/dev/null | grep -E "SDK|sdk"', { timeout: 10000 }),
        listSimulators(),
      ]);

      const bootedSims = simulators.success
        ? simulators.simulators.filter(s => s.state === 'Booted')
        : [];

      res.json({
        status: 'healthy',
        xcode: xcodeVersion.stdout || 'unknown',
        swift: swiftVersion.stdout || 'unknown',
        sdks_available: sdks.stdout ? sdks.stdout.split('\n').filter(Boolean).length : 0,
        simulators_total: simulators.success ? simulators.simulators.length : 0,
        simulators_booted: bootedSims.length,
        signing: 'ad-hoc only (no developer identity)',
        capabilities: [
          'swiftc multi-file compilation',
          'xcodebuild with SPM',
          '.app bundle creation',
          'ad-hoc code signing',
          'iOS Simulator deployment',
          'build error parsing',
        ],
      });
    } catch (err) {
      res.status(500).json({ status: 'unhealthy', error: err.message });
    }
  });

  console.log('[xcode] Routes mounted: /xcode/*');
}

// ============================================================================
// TOOL SCHEMAS (for brain.js integration)
// ============================================================================

/**
 * Tool schemas to add to brain.js TOOL_SCHEMAS array.
 * These define how the AI brain can invoke Xcode automation.
 */
const XCODE_TOOL_SCHEMAS = [
  {
    name: 'xcode_create_project',
    description: 'Create a new Swift/SwiftUI project with proper structure. Generates Sources/, Resources/Info.plist, build.sh (or Package.swift for SPM), and a template entry point. Use this to scaffold new macOS or iOS apps before writing code.',
    input_schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Project name (e.g., "MyApp", "CapyWidget"). Used for binary name, bundle ID, and directory.',
        },
        path: {
          type: 'string',
          description: 'Directory path for the project (e.g., "~/capy-bridge/MyApp"). Will be created if it doesn\'t exist.',
        },
        platform: {
          type: 'string',
          enum: ['macos', 'ios'],
          description: 'Target platform (default: macos). macOS uses AppKit+SwiftUI, iOS uses UIKit+SwiftUI.',
        },
        template: {
          type: 'string',
          enum: ['swiftui', 'cli', 'menubar'],
          description: 'App template (default: swiftui). menubar creates an LSUIElement app with no dock icon.',
        },
        use_spm: {
          type: 'boolean',
          description: 'Use Swift Package Manager with Package.swift (default: false). If false, uses swiftc with build.sh.',
        },
        frameworks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional frameworks to link (e.g., ["CoreAudio", "ScreenCaptureKit", "WebKit"]).',
        },
      },
      required: ['name', 'path'],
    },
  },
  {
    name: 'xcode_build',
    description: 'Build a Swift project. Auto-detects build strategy (swiftc for simple projects, xcodebuild for SPM). Returns structured diagnostics with file, line, column for each error. Creates .app bundle with ad-hoc code signing.',
    input_schema: {
      type: 'object',
      properties: {
        project_dir: {
          type: 'string',
          description: 'Path to project root directory containing Sources/ or Package.swift.',
        },
        strategy: {
          type: 'string',
          enum: ['swiftc', 'xcodebuild', 'auto'],
          description: 'Build strategy (default: auto). auto detects Package.swift for xcodebuild, otherwise swiftc.',
        },
        output_name: {
          type: 'string',
          description: 'Name for the output binary/app. Defaults to directory name.',
        },
        platform: {
          type: 'string',
          enum: ['macos', 'ios-simulator'],
          description: 'Target platform (default: macos).',
        },
        frameworks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Frameworks to link (overrides defaults). Default macOS: SwiftUI, AppKit, Foundation.',
        },
        create_bundle: {
          type: 'boolean',
          description: 'Create .app bundle after compilation (default: true). Only applies to swiftc strategy.',
        },
        extra_flags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional compiler flags (e.g., ["-DDEBUG", "-Xlinker", "-rpath"]).',
        },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'xcode_deploy',
    description: 'Full deployment pipeline: build + bundle + optional simulator install + launch. For macOS: builds and opens the .app. For iOS: builds, boots simulator, installs, and launches. Returns step-by-step results with diagnostics.',
    input_schema: {
      type: 'object',
      properties: {
        project_dir: {
          type: 'string',
          description: 'Path to project root directory.',
        },
        output_name: {
          type: 'string',
          description: 'Name for the output binary/app.',
        },
        platform: {
          type: 'string',
          enum: ['macos', 'ios-simulator'],
          description: 'Target platform (default: macos).',
        },
        simulator: {
          type: 'string',
          description: 'Simulator name or UDID for iOS deployment (e.g., "iPhone 17 Pro").',
        },
        bundle_id: {
          type: 'string',
          description: 'App bundle ID for simulator launch (e.g., "com.capy.myapp").',
        },
        launch_args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command-line arguments to pass to the launched app.',
        },
        frameworks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Frameworks to link.',
        },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'xcode_list_simulators',
    description: 'List available iOS/visionOS simulators with their boot state, runtime, and UDID. Use to find simulator names before deploying. Can filter by platform or state.',
    input_schema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          description: 'Filter by platform (e.g., "iOS", "visionOS"). Case-insensitive partial match.',
        },
        state: {
          type: 'string',
          enum: ['Booted', 'Shutdown'],
          description: 'Filter by simulator state.',
        },
      },
    },
  },
  {
    name: 'xcode_boot_simulator',
    description: 'Boot an iOS simulator by name or UDID. The simulator must be booted before apps can be installed or launched. Returns success if already booted.',
    input_schema: {
      type: 'object',
      properties: {
        simulator: {
          type: 'string',
          description: 'Simulator name (e.g., "iPhone 17 Pro") or UDID.',
        },
      },
      required: ['simulator'],
    },
  },
];

// ============================================================================
// MODULE EXPORTS
// ============================================================================

module.exports = {
  mountXcodeRoutes,
  XCODE_TOOL_SCHEMAS,

  // Expose internals for testing/direct use
  parseSwiftDiagnostics,
  summarizeDiagnostics,
  buildWithSwiftc,
  buildWithXcodebuild,
  listSimulators,
  bootSimulator,
  installOnSimulator,
  launchOnSimulator,
  generatePackageSwift,
  generateInfoPlist,
  generateAppEntryPoint,
};
