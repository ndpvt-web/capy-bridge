import SwiftUI

struct HeaderView: View {
    @ObservedObject var appState: AppState

    var body: some View {
        HStack(spacing: 8) {
            // Animated orb (replaces simple status dot)
            OrbView(state: appState.voiceState, size: 28)

            // Title
            Text("Hey Capy")
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .foregroundStyle(.primary)

            Spacer()

            // Status badge
            Text(appState.displayStatus)
                .font(.system(size: 10, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                    Capsule()
                        .fill(Color.white.opacity(0.06))
                        .overlay(
                            Capsule()
                                .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5)
                        )
                )

            // Audio routing indicator
            AudioIndicator(appState: appState)

            // Mic mute/unmute button
            Button(action: {
                appState.micToggleAction.send()
            }) {
                Image(systemName: appState.isMicMuted ? "mic.slash.fill" : "mic.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(appState.isMicMuted ? .red.opacity(0.9) : .green.opacity(0.8))
                    .frame(width: 22, height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 5)
                            .fill(appState.isMicMuted ? Color.red.opacity(0.15) : Color.white.opacity(0.06))
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(appState.isMicMuted ? "Unmute mic" : "Mute mic")

            // Voice agent power button
            Button(action: {
                appState.voiceAgentToggleAction.send()
            }) {
                Image(systemName: "power")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(appState.isVoiceAgentRunning ? .green.opacity(0.9) : .secondary.opacity(0.5))
                    .frame(width: 22, height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 5)
                            .fill(appState.isVoiceAgentRunning ? Color.green.opacity(0.15) : Color.white.opacity(0.04))
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(appState.isVoiceAgentRunning ? "Stop voice agent" : "Start voice agent")

            // Collapse / expand toggle
            Button(action: {
                withAnimation(.easeInOut(duration: 0.2)) {
                    appState.isExpanded.toggle()
                }
            }) {
                Image(systemName: appState.isExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }
}
