import SwiftUI

struct MeetingProxyView: View {
    @ObservedObject var appState: AppState
    let onStart: (Bool, String?) -> Void   // (autoPilot, instructions)
    let onStop: () -> Void
    let onInstructUpdate: (String) -> Void
    let onToggleAutopilot: () -> Void
    let onToggleMute: () -> Void
    let onGenerate: () -> Void
    let onSend: () -> Void
    let onCancel: () -> Void

    @State private var instructions: String = ""
    @State private var instructDebounce: Task<Void, Never>?

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack {
                Image(systemName: "person.2.fill")
                    .foregroundStyle(.purple)
                Text("Meeting Proxy")
                    .font(.system(size: 14, weight: .semibold, design: .rounded))
                Spacer()
                Text(appState.proxyStatus)
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(proxyStatusColor)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            Divider().opacity(0.3)

            // Instructions
            VStack(alignment: .leading, spacing: 4) {
                Text("Instructions")
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)

                TextEditor(text: $instructions)
                    .font(.system(size: 12, design: .rounded))
                    .frame(height: 50)
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(Color.white.opacity(0.06))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8)
                                    .strokeBorder(Color.white.opacity(0.1), lineWidth: 0.5)
                            )
                    )
                    .onChange(of: instructions) { _ in
                        debounceInstructUpdate()
                    }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)

            // Action buttons
            if appState.isProxyActive {
                HStack(spacing: 8) {
                    actionButton(
                        title: appState.proxyAutoPilot ? "Auto: ON" : "Auto: OFF",
                        isOn: appState.proxyAutoPilot,
                        color: .blue
                    ) { onToggleAutopilot() }

                    actionButton(
                        title: appState.proxyMuted ? "Unmute" : "Mute",
                        isOn: appState.proxyMuted,
                        color: .orange
                    ) { onToggleMute() }

                    actionButton(
                        title: "Generate",
                        isOn: false,
                        color: .purple
                    ) { onGenerate() }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }

            // Context stream
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(appState.proxyContext.enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.system(size: 11, design: .rounded))
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }
            .frame(maxHeight: 120)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color.white.opacity(0.03))
            )
            .padding(.horizontal, 12)

            // Response card (when pending)
            if appState.proxyHasPending || !appState.proxyResponseText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(appState.proxyResponseIsAuto ? "Auto Response" : "Pending Response")
                            .font(.system(size: 10, weight: .semibold, design: .rounded))
                            .foregroundStyle(appState.proxyResponseIsAuto ? .green : .orange)
                        Spacer()
                    }

                    Text(appState.proxyResponseText)
                        .font(.system(size: 12, design: .rounded))
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if appState.proxyHasPending && !appState.proxyResponseIsAuto {
                        HStack(spacing: 10) {
                            Button(action: { onSend() }) {
                                Text("Send")
                                    .font(.system(size: 11, weight: .semibold, design: .rounded))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 6)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6)
                                            .fill(Color.green.opacity(0.8))
                                    )
                            }
                            .buttonStyle(.plain)

                            Button(action: { onCancel() }) {
                                Text("Skip")
                                    .font(.system(size: 11, weight: .medium, design: .rounded))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 6)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6)
                                            .fill(Color.white.opacity(0.06))
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10)
                        .fill(Color.white.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .strokeBorder(
                                    appState.proxyHasPending ? Color.orange.opacity(0.3) : Color.white.opacity(0.1),
                                    lineWidth: 0.5
                                )
                        )
                )
                .padding(.horizontal, 12)
                .padding(.top, 6)
            }

            Spacer(minLength: 4)
            Divider().opacity(0.3)

            // Start / Stop
            Button(action: {
                if appState.isProxyActive {
                    onStop()
                } else {
                    onStart(appState.proxyAutoPilot, instructions.isEmpty ? nil : instructions)
                }
            }) {
                Text(appState.isProxyActive ? "Stop Proxy" : "Start Proxy")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(appState.isProxyActive ? Color.red.opacity(0.8) : Color.purple.opacity(0.8))
                    )
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    private var proxyStatusColor: Color {
        let s = appState.proxyStatus
        if s.contains("Muted") { return .orange }
        if s.contains("Generating") { return .purple }
        if s.contains("Active") { return .green }
        if s.contains("Speaking") { return .green }
        return .secondary
    }

    private func actionButton(title: String, isOn: Bool, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 10, weight: .medium, design: .rounded))
                .foregroundStyle(isOn ? .white : .secondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    Capsule()
                        .fill(isOn ? color.opacity(0.3) : Color.white.opacity(0.06))
                        .overlay(
                            Capsule()
                                .strokeBorder(
                                    isOn ? color.opacity(0.5) : Color.white.opacity(0.08),
                                    lineWidth: 0.5
                                )
                        )
                )
        }
        .buttonStyle(.plain)
    }

    private func debounceInstructUpdate() {
        instructDebounce?.cancel()
        instructDebounce = Task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if !Task.isCancelled && appState.isProxyActive {
                onInstructUpdate(instructions)
            }
        }
    }
}
