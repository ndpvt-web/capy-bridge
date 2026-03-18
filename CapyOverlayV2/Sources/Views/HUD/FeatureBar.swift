import SwiftUI

struct FeatureBar: View {
    @ObservedObject var appState: AppState

    var body: some View {
        HStack(spacing: 4) {
            PillButton(
                title: "Notes",
                icon: "note.text",
                isActive: appState.openPanels.contains(.notes) || appState.isMeetingActive
            ) {
                toggleFeature(.notes)
            }

            PillButton(
                title: "Proxy",
                icon: "person.2",
                isActive: appState.openPanels.contains(.proxy) || appState.isProxyActive
            ) {
                toggleFeature(.proxy)
            }

            PillButton(
                title: "Rec",
                icon: "record.circle",
                isActive: appState.openPanels.contains(.rec) || appState.isMacroRecording
            ) {
                toggleFeature(.rec)
            }

            PillButton(
                title: "Macros",
                icon: "square.grid.2x2",
                isActive: appState.openPanels.contains(.macros)
            ) {
                toggleFeature(.macros)
            }

            PillButton(
                title: "Call",
                icon: "phone",
                isActive: appState.openPanels.contains(.call) || appState.isCallActive
            ) {
                toggleFeature(.call)
            }

            Spacer().frame(width: 2)

            // TTS engine toggle — one tap to switch
            TTSToggleButton(appState: appState)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    private func toggleFeature(_ feature: ActiveFeature) {
        withAnimation(.easeInOut(duration: 0.2)) {
            if appState.openPanels.contains(feature) {
                appState.openPanels.remove(feature)
            } else {
                appState.openPanels.insert(feature)
            }
        }
    }
}

// Dedicated TTS engine toggle button
// Tap: switch engine, send to server, update voice to first available
struct TTSToggleButton: View {
    @ObservedObject var appState: AppState
    @State private var isSwitching = false

    private var isKokoro: Bool {
        appState.selectedTTSEngine == "kokoro"
    }

    var body: some View {
        Button(action: { switchEngine() }) {
            HStack(spacing: 3) {
                Image(systemName: isKokoro ? "hare.fill" : "person.wave.2.fill")
                    .font(.system(size: 8, weight: .semibold))
                Text(isKokoro ? "Kokoro" : "Qwen3")
                    .font(.system(size: 9, weight: .medium, design: .rounded))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(isKokoro ? .purple : .orange)
            .padding(.horizontal, 7)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(isKokoro ? Color.purple.opacity(0.2) : Color.orange.opacity(0.2))
                    .overlay(
                        Capsule()
                            .strokeBorder(
                                isKokoro ? Color.purple.opacity(0.5) : Color.orange.opacity(0.5),
                                lineWidth: 0.5
                            )
                    )
            )
            .opacity(isSwitching ? 0.5 : 1.0)
        }
        .buttonStyle(.plain)
        .disabled(isSwitching)
    }

    private func switchEngine() {
        isSwitching = true
        let newEngine = isKokoro ? "qwen3" : "kokoro"

        // Pick a default voice for the new engine
        let defaultVoice = newEngine == "kokoro" ? "af_heart" : "nivesh"

        // Update UI immediately
        withAnimation(.easeInOut(duration: 0.15)) {
            appState.selectedTTSEngine = newEngine
            appState.selectedTTSVoice = defaultVoice
        }

        // Send to server
        Task {
            let config = Configuration.parse()
            let client = APIClient(baseURL: config.baseURL, token: config.token)
            do {
                try await client.callAgentConfig(voice: defaultVoice, ttsEngine: newEngine)
            } catch {
                print("[TTS Toggle] Failed to update server: \(error)")
            }
            await MainActor.run {
                isSwitching = false
            }
        }
    }
}
