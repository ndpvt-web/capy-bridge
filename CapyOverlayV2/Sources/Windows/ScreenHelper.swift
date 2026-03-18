import AppKit

enum ScreenHelper {
    /// Returns the screen where the mouse cursor currently resides.
    /// Falls back to NSScreen.main, then the first available screen.
    static var activeScreen: NSScreen {
        let mouseLocation = NSEvent.mouseLocation
        return NSScreen.screens.first(where: {
            NSMouseInRect(mouseLocation, $0.frame, false)
        }) ?? NSScreen.main ?? NSScreen.screens[0]
    }
}
