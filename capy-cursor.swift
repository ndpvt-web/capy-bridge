#!/usr/bin/env swift
// ============================================================
// Capy Cursor - Visual Action Indicator for Capy AI Agent
//
// Shows a Siri-like ripple animation at the agent's action point.
// Always on top, click-through, invisible to screencapture.
//
// Compile: swiftc capy-cursor.swift -o capy-cursor -framework Cocoa -O
// Usage:   ./capy-cursor <action> <x> <y> [label]
//
// Actions: click, double_click, right_click, scroll, drag, type, move
// Colors:  blue (click), orange (right_click), green (type), purple (scroll), red (drag)
// ============================================================

import Cocoa

// --- Transparent, click-through, always-on-top, non-capturable overlay window ---
class Overlay: NSWindow {
    init(at screenPt: NSPoint, size s: CGFloat) {
        let scr = NSScreen.main ?? NSScreen.screens[0]
        let cocoaY = scr.frame.height - screenPt.y  // flip: top-left origin -> bottom-left
        super.init(
            contentRect: NSRect(x: screenPt.x - s/2, y: cocoaY - s/2, width: s, height: s),
            styleMask: .borderless, backing: .buffered, defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        level = .init(Int(CGWindowLevelForKey(.floatingWindow)) + 100)
        ignoresMouseEvents = true
        collectionBehavior = [.canJoinAllSpaces, .stationary]
        hasShadow = false
        // Invisible to screencapture - agent screenshots won't show the indicator
        if #available(macOS 12.0, *) { sharingType = .none }
    }
}

// --- Animated ripple view ---
class Ripple: NSView {
    var t: CGFloat = 0          // animation progress 0..1
    var accent = NSColor(srgbRed: 0.357, green: 0.561, blue: 0.976, alpha: 1)  // Capy blue
    var label = ""

    override func draw(_ dirtyRect: NSRect) {
        let cx = bounds.midX
        let cy = bounds.midY + (label.isEmpty ? 0 : 10)
        let ease = 1 - pow(1 - t, 3)      // cubic ease-out
        let fade = max(0, 1 - t)

        // --- Outer ripple ring ---
        let r1 = 30 * ease
        accent.withAlphaComponent(fade * 0.45).setStroke()
        let ring1 = NSBezierPath(ovalIn: NSRect(x: cx - r1, y: cy - r1, width: r1 * 2, height: r1 * 2))
        ring1.lineWidth = 2.5
        ring1.stroke()

        // --- Inner ripple ring (delayed) ---
        if t > 0.12 {
            let t2 = (t - 0.12) / 0.88
            let ease2 = 1 - pow(1 - t2, 3)
            let fade2 = max(0, 1 - t2)
            let r2 = 18 * ease2
            accent.withAlphaComponent(fade2 * 0.25).setStroke()
            let ring2 = NSBezierPath(ovalIn: NSRect(x: cx - r2, y: cy - r2, width: r2 * 2, height: r2 * 2))
            ring2.lineWidth = 1.5
            ring2.stroke()
        }

        // --- Soft glow ---
        accent.withAlphaComponent(fade * 0.12).setFill()
        NSBezierPath(ovalIn: NSRect(x: cx - 14, y: cy - 14, width: 28, height: 28)).fill()

        // --- Center dot ---
        let dr = 4.5 * max(0.5, 1 - t * 0.4)
        accent.withAlphaComponent(fade * 0.9).setFill()
        NSBezierPath(ovalIn: NSRect(x: cx - dr, y: cy - dr, width: dr * 2, height: dr * 2)).fill()

        // --- Label pill ---
        if !label.isEmpty {
            let lFade = max(0, min(1, fade * 1.8))
            if lFade > 0.05 {
                let ps = NSMutableParagraphStyle()
                ps.alignment = .center
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.systemFont(ofSize: 10, weight: .semibold),
                    .foregroundColor: NSColor.white.withAlphaComponent(lFade * 0.9),
                    .paragraphStyle: ps
                ]
                let attrStr = NSAttributedString(string: label, attributes: attrs)
                let sz = attrStr.size()
                let pill = NSRect(x: cx - sz.width/2 - 8, y: 2, width: sz.width + 16, height: sz.height + 6)
                NSColor(white: 0, alpha: lFade * 0.6).setFill()
                NSBezierPath(roundedRect: pill, xRadius: 8, yRadius: 8).fill()
                attrStr.draw(at: NSPoint(x: cx - sz.width/2, y: 5))
            }
        }
    }
}

// ============================================================
// MAIN
// ============================================================
guard CommandLine.arguments.count >= 4,
      let x = Double(CommandLine.arguments[2]),
      let y = Double(CommandLine.arguments[3]) else {
    fputs("Usage: capy-cursor <action> <x> <y> [label]\n", stderr)
    exit(1)
}

let action = CommandLine.arguments[1]
let label  = CommandLine.arguments.count >= 5 ? CommandLine.arguments[4] : ""

let app = NSApplication.shared
app.setActivationPolicy(.accessory)  // no dock icon

let sz: CGFloat = 80
let win = Overlay(at: NSPoint(x: x, y: y), size: sz)
let view = Ripple(frame: NSRect(x: 0, y: 0, width: sz, height: sz))
view.label = label

// Action-specific accent color
switch action {
case "right_click":
    view.accent = NSColor(srgbRed: 1.0, green: 0.624, blue: 0.039, alpha: 1)   // orange
case "type", "type_text":
    view.accent = NSColor(srgbRed: 0.204, green: 0.780, blue: 0.349, alpha: 1)  // green
case "scroll":
    view.accent = NSColor(srgbRed: 0.616, green: 0.384, blue: 1.0, alpha: 1)    // purple
case "drag", "mouse_down", "mouse_up":
    view.accent = NSColor(srgbRed: 0.984, green: 0.376, blue: 0.376, alpha: 1)  // red
default:
    break  // default Capy blue
}

win.contentView = view
win.orderFrontRegardless()

// --- Animate at 60fps, auto-terminate ---
let start = Date()
let duration = 0.55

Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { timer in
    view.t = min(CGFloat(Date().timeIntervalSince(start) / duration), 1.0)
    view.needsDisplay = true
    if view.t >= 1.0 {
        timer.invalidate()
        app.terminate(nil)
    }
}

// Safety: hard terminate after 1 second
DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
    app.terminate(nil)
}

app.run()