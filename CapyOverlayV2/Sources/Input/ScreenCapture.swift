import ScreenCaptureKit
import AppKit

class ScreenCapture {
    private var cachedFilter: SCContentFilter?
    private var cachedConfig: SCStreamConfiguration?

    /// Pre-warm the screen capture pipeline. Returns true if setup succeeded.
    func setup() async -> Bool {
        if #available(macOS 14.0, *) {
            if !CGPreflightScreenCaptureAccess() {
                print("[CapyOverlay v2] Screen recording permission not granted")
                return false
            }
        }

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first else {
                print("[CapyOverlay v2] No display found")
                return false
            }

            cachedFilter = SCContentFilter(display: display, excludingWindows: [])

            let cfg = SCStreamConfiguration()
            let scale = min(1.0, 1280.0 / Double(display.width))
            cfg.width = Int(Double(display.width) * scale)
            cfg.height = Int(Double(display.height) * scale)
            cfg.scalesToFit = true
            cfg.showsCursor = false
            cachedConfig = cfg

            print("[CapyOverlay v2] Screen capture setup: \(cfg.width)x\(cfg.height)")
            return true
        } catch {
            print("[CapyOverlay v2] Screen capture setup failed: \(error)")
            return false
        }
    }

    /// Capture a screenshot as JPEG base64 + CGImage for hashing.
    func capture() async -> (base64: String, image: CGImage)? {
        if cachedFilter == nil || cachedConfig == nil {
            let ok = await setup()
            if !ok { return nil }
        }

        guard let filter = cachedFilter, let cfg = cachedConfig else { return nil }

        do {
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            let bitmapRep = NSBitmapImageRep(cgImage: image)
            guard let jpegData = bitmapRep.representation(
                using: .jpeg,
                properties: [.compressionFactor: 0.6]
            ) else { return nil }
            return (base64: jpegData.base64EncodedString(), image: image)
        } catch {
            // Filter may be stale (display changed), invalidate and retry next time
            cachedFilter = nil
            cachedConfig = nil
            return nil
        }
    }

    /// Invalidate cached filter/config (e.g. when display changes).
    func invalidate() {
        cachedFilter = nil
        cachedConfig = nil
    }
}
