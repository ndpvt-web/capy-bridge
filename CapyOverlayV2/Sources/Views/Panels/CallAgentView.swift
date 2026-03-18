import SwiftUI

struct CallAgentView: View {
    @ObservedObject var appState: AppState
    let onStart: (String?) -> Void
    let onStop: () -> Void
    let onConfigUpdate: (String) -> Void

    @State private var instructions: String = ""
    @State private var debounceTask: Task<Void, Never>?
    @State private var selectedLanguageFilter: String = "All"
    @State private var showTTSSettings: Bool = false

    private var availableLanguages: [String] {
        let langs = Set(filteredByEngine.map { $0.language })
        return ["All"] + langs.sorted()
    }

    private var filteredByEngine: [TTSVoiceInfo] {
        appState.availableTTSVoices.filter { $0.engine == appState.selectedTTSEngine }
    }

    private var filteredVoices: [TTSVoiceInfo] {
        if selectedLanguageFilter == "All" {
            return filteredByEngine
        }
        return filteredByEngine.filter { $0.language == selectedLanguageFilter }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack {
                Image(systemName: "phone.fill")
                    .foregroundStyle(.green)
                Text("Call Agent")
                    .font(.system(size: 14, weight: .semibold, design: .rounded))
                Spacer()
                Text(appState.callStatus)
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(statusColor)
                    .lineLimit(1)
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
                    .frame(height: 60)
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
                        debounceConfigUpdate()
                    }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)

            // TTS Settings Toggle
            HStack(spacing: 8) {
                Image(systemName: "waveform")
                    .foregroundStyle(.purple)
                    .font(.system(size: 11))
                Text("TTS Settings")
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
                Spacer()
                Text(appState.selectedTTSEngine == "kokoro" ? "Kokoro" : "Qwen3")
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(.purple)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Color.purple.opacity(0.15)))
                Text(appState.selectedTTSVoice)
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Image(systemName: showTTSSettings ? "chevron.up" : "chevron.down")
                    .font(.system(size: 9))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .contentShape(Rectangle())
            .onTapGesture { withAnimation(.easeInOut(duration: 0.2)) { showTTSSettings.toggle() } }

            // TTS Settings Panel (expandable)
            if showTTSSettings {
                VStack(spacing: 8) {
                    // Engine selector
                    HStack(spacing: 6) {
                        ForEach(appState.availableTTSEngines, id: \.self) { engine in
                            Button(action: {
                                switchEngine(to: engine)
                            }) {
                                VStack(spacing: 2) {
                                    Image(systemName: engine == "kokoro" ? "hare" : "person.wave.2")
                                        .font(.system(size: 14))
                                    Text(engine == "kokoro" ? "Kokoro" : "Qwen3 Clone")
                                        .font(.system(size: 10, weight: .medium, design: .rounded))
                                    Text(engine == "kokoro" ? "53 voices, fast" : "Your voice clone")
                                        .font(.system(size: 8, design: .rounded))
                                        .foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .background(
                                    RoundedRectangle(cornerRadius: 8)
                                        .fill(appState.selectedTTSEngine == engine
                                              ? Color.purple.opacity(0.2)
                                              : Color.white.opacity(0.04))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 8)
                                                .strokeBorder(appState.selectedTTSEngine == engine
                                                              ? Color.purple.opacity(0.5)
                                                              : Color.white.opacity(0.08), lineWidth: 1)
                                        )
                                )
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(appState.selectedTTSEngine == engine ? .purple : .secondary)
                        }
                    }

                    // Language filter (only for Kokoro which has multiple languages)
                    if appState.selectedTTSEngine == "kokoro" {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 4) {
                                ForEach(availableLanguages, id: \.self) { lang in
                                    Button(action: {
                                        selectedLanguageFilter = lang
                                    }) {
                                        Text(langShort(lang))
                                            .font(.system(size: 9, weight: .medium, design: .rounded))
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(
                                                Capsule().fill(selectedLanguageFilter == lang
                                                               ? Color.blue.opacity(0.2)
                                                               : Color.white.opacity(0.04))
                                            )
                                            .foregroundStyle(selectedLanguageFilter == lang ? .blue : .secondary)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    // Voice picker
                    if !filteredVoices.isEmpty {
                        Picker("Voice", selection: $appState.selectedTTSVoice) {
                            ForEach(filteredVoices) { voice in
                                HStack {
                                    Text(voice.name)
                                    if !voice.gender.isEmpty && voice.gender != "Unknown" {
                                        Text("(\(voice.gender.prefix(1)))")
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                .tag(voice.name)
                            }
                        }
                        .pickerStyle(.menu)
                        .onChange(of: appState.selectedTTSVoice) { newVoice in
                            applyTTSConfig(voice: newVoice, engine: nil)
                        }
                    } else {
                        Text("No voices available")
                            .font(.system(size: 11, design: .rounded))
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            // Transcript
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        ForEach(appState.callTranscript) { entry in
                            callTurnRow(entry: entry)
                                .id(entry.id)
                        }

                        if !appState.callPartialText.isEmpty {
                            HStack(alignment: .top, spacing: 6) {
                                Text(">")
                                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                                    .foregroundStyle(.blue.opacity(0.5))
                                    .frame(width: 14, alignment: .leading)
                                Text(appState.callPartialText)
                                    .font(.system(size: 12, design: .rounded))
                                    .foregroundStyle(.secondary)
                            }
                            .id("partial")
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }
                .frame(maxHeight: .infinity)
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color.white.opacity(0.03))
                )
                .padding(.horizontal, 12)
                .onChange(of: appState.callTranscript.count) { _ in
                    withAnimation {
                        if let last = appState.callTranscript.last {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }

            // Stats bar
            HStack(spacing: 20) {
                statItem(label: "Turns", value: "\(appState.callTurnCount)")
                statItem(label: "LLM", value: appState.callLLMLatency)
                statItem(label: "TTS", value: appState.callTTSLatency)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)

            Divider().opacity(0.3)

            // Start / Stop button
            Button(action: {
                if appState.isCallActive {
                    onStop()
                } else {
                    onStart(instructions.isEmpty ? nil : instructions)
                }
            }) {
                Text(appState.isCallActive ? "Stop" : "Start")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(appState.isCallActive ? Color.red.opacity(0.8) : Color.green.opacity(0.8))
                    )
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
        .task {
            let config = Configuration.parse()
            let client = APIClient(baseURL: config.baseURL, token: config.token)
            do {
                let (voices, current, currentEngine, engines) = try await client.callAgentVoices()
                await MainActor.run {
                    appState.availableTTSVoices = voices
                    appState.availableTTSEngines = engines
                    if !current.isEmpty { appState.selectedTTSVoice = current }
                    if !currentEngine.isEmpty { appState.selectedTTSEngine = currentEngine }
                }
            } catch {
                await MainActor.run {
                    appState.availableTTSVoices = [
                        TTSVoiceInfo(name: "nivesh", type: "cloned", description: "Cloned voice", engine: "qwen3", language: "English", gender: "Male"),
                        TTSVoiceInfo(name: "af_heart", type: "preset", description: "American English Female", engine: "kokoro", language: "American English", gender: "Female"),
                    ]
                }
            }
        }
    }

    private func switchEngine(to engine: String) {
        appState.selectedTTSEngine = engine
        selectedLanguageFilter = "All"
        // Auto-select first voice for new engine
        if let first = filteredByEngine.first {
            appState.selectedTTSVoice = first.name
        }
        applyTTSConfig(voice: appState.selectedTTSVoice, engine: engine)
    }

    private func applyTTSConfig(voice: String?, engine: String?) {
        Task {
            let config = Configuration.parse()
            try? await APIClient(
                baseURL: config.baseURL,
                token: config.token
            ).callAgentConfig(voice: voice, ttsEngine: engine)
        }
    }

    private func langShort(_ lang: String) -> String {
        switch lang {
        case "All": return "All"
        case "American English": return "US"
        case "British English": return "UK"
        case "Japanese": return "JP"
        case "Chinese": return "ZH"
        case "Hindi": return "HI"
        case "Spanish": return "ES"
        case "French": return "FR"
        case "Italian": return "IT"
        case "Portuguese": return "PT"
        default: return String(lang.prefix(3))
        }
    }

    private func callTurnRow(entry: CallTranscriptEntry) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Text(entry.role == "user" ? ">" : "<")
                .font(.system(size: 12, weight: .bold, design: .monospaced))
                .foregroundStyle(entry.role == "user" ? .blue : .green)
                .frame(width: 14, alignment: .leading)
            Text(entry.text)
                .font(.system(size: 12, design: .rounded))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
        }
    }

    private var statusColor: Color {
        let s = appState.callStatus
        if s.contains("Error") { return .red }
        if s.contains("Speaking") { return .green }
        if s.contains("Active") { return .green }
        if s.contains("Hearing") || s.contains("Listening") { return .blue }
        return .secondary
    }

    private func statItem(label: String, value: String) -> some View {
        VStack(spacing: 2) {
            Text(value)
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(.primary)
            Text(label)
                .font(.system(size: 9, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
        }
    }

    private func debounceConfigUpdate() {
        debounceTask?.cancel()
        debounceTask = Task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if !Task.isCancelled && appState.isCallActive {
                onConfigUpdate(instructions)
            }
        }
    }
}
