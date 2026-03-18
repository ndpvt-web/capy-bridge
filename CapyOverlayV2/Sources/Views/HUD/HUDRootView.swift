import SwiftUI

struct ViewHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

struct HUDRootView: View {
    @ObservedObject var appState: AppState

    var body: some View {
        VStack(spacing: 0) {
            HeaderView(appState: appState)

            if appState.isExpanded {
                VStack(spacing: 0) {
                    // Feature bar
                    FeatureBar(appState: appState)

                    // Content cards
                    VStack(spacing: 6) {
                        // Macro recording indicator
                        if appState.isMacroRecording {
                            GlassCard {
                                HStack(spacing: 6) {
                                    Circle()
                                        .fill(Color.red)
                                        .frame(width: 6, height: 6)
                                    Text("Recording macro")
                                        .font(.system(size: 11, weight: .medium, design: .rounded))
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    Text("\(appState.macroStepCount) steps")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }

                        // Live transcript
                        if !appState.transcriptText.isEmpty {
                            GlassCard {
                                Text(appState.transcriptText)
                                    .font(.system(size: 12, weight: .regular, design: .rounded))
                                    .foregroundStyle(appState.isInterim ? .secondary : .primary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .opacity(appState.isInterim ? 0.7 : 1.0)
                            }
                        }

                        // Command being executed
                        if !appState.commandText.isEmpty {
                            GlassCard {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Image(systemName: "terminal")
                                            .font(.system(size: 10))
                                            .foregroundStyle(.purple)
                                        Text(appState.commandText)
                                            .font(.system(size: 11, weight: .medium, design: .rounded))
                                            .foregroundStyle(.primary)
                                    }

                                    ForEach(Array(appState.commandSteps.enumerated()), id: \.offset) { _, step in
                                        HStack(spacing: 4) {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.system(size: 8))
                                                .foregroundStyle(.green)
                                            Text(step)
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(.secondary)
                                        }
                                        .padding(.leading, 16)
                                    }
                                }
                            }
                        }

                        // Speaking text
                        if !appState.speakingText.isEmpty && appState.voiceState == .speaking {
                            GlassCard {
                                HStack(spacing: 6) {
                                    Image(systemName: "speaker.wave.2.fill")
                                        .font(.system(size: 10))
                                        .foregroundStyle(.green)
                                    Text(appState.speakingText)
                                        .font(.system(size: 11, weight: .regular, design: .rounded))
                                        .foregroundStyle(.primary)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }

                        // Result
                        if !appState.resultText.isEmpty {
                            GlassCard {
                                Text(appState.resultText)
                                    .font(.system(size: 11, weight: .regular, design: .rounded))
                                    .foregroundStyle(.primary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }

                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(width: 340)
        .background(
            GeometryReader { geo in
                Color.clear
                    .preference(key: ViewHeightKey.self, value: geo.size.height)
            }
        )
        .onPreferenceChange(ViewHeightKey.self) { height in
            DispatchQueue.main.async {
                appState.hudContentHeight = height
            }
        }
        .animation(.easeInOut(duration: 0.25), value: appState.isExpanded)
        .animation(.easeInOut(duration: 0.2), value: appState.transcriptText.isEmpty)
        .animation(.easeInOut(duration: 0.2), value: appState.commandText.isEmpty)
        .animation(.easeInOut(duration: 0.2), value: appState.resultText.isEmpty)
        .animation(.easeInOut(duration: 0.2), value: appState.isMacroRecording)
    }
}
