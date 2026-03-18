import SwiftUI

struct MacroLibraryView: View {
    @ObservedObject var appState: AppState
    let onRun: (String) -> Void
    let onDelete: (String) -> Void
    let onRefresh: () -> Void

    @State private var searchText: String = ""

    var filteredMacros: [MacroMetadata] {
        if searchText.isEmpty { return appState.macroList }
        let query = searchText.lowercased()
        return appState.macroList.filter {
            $0.name.lowercased().contains(query) ||
            $0.description.lowercased().contains(query) ||
            $0.appContext.lowercased().contains(query) ||
            $0.tags.contains(where: { $0.lowercased().contains(query) })
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack {
                Image(systemName: "square.grid.2x2.fill")
                    .foregroundStyle(.purple)
                Text("Macro Library")
                    .font(.system(size: 14, weight: .semibold, design: .rounded))
                Spacer()
                Text("\(appState.macroList.count) macros")
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            Divider().opacity(0.3)

            // Search bar
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                    .font(.system(size: 12))
                TextField("Search macros...", text: $searchText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, design: .rounded))
                if !searchText.isEmpty {
                    Button(action: { searchText = "" }) {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .font(.system(size: 11))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(8)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color.white.opacity(0.06))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .strokeBorder(Color.white.opacity(0.1), lineWidth: 0.5)
                    )
            )
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            // Content
            if appState.macroLibraryLoading {
                VStack(spacing: 8) {
                    ProgressView()
                        .scaleEffect(0.8)
                    Text("Loading macros...")
                        .font(.system(size: 11, design: .rounded))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filteredMacros.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: searchText.isEmpty ? "tray" : "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .font(.system(size: 24))
                    Text(searchText.isEmpty ? "No macros recorded yet" : "No matching macros")
                        .font(.system(size: 12, design: .rounded))
                        .foregroundStyle(.secondary)
                    if searchText.isEmpty {
                        Text("Click 'Rec' in the HUD to start recording")
                            .font(.system(size: 11, design: .rounded))
                            .foregroundStyle(.tertiary)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(filteredMacros) { macro in
                            macroCard(macro)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                }
            }

            Divider().opacity(0.3)

            // Footer with refresh
            HStack {
                Button(action: onRefresh) {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 10))
                        Text("Refresh")
                            .font(.system(size: 11, weight: .medium, design: .rounded))
                    }
                }
                .buttonStyle(.plain)
                .foregroundStyle(.blue)

                Spacer()

                if appState.isMacroRecording {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(Color.red)
                            .frame(width: 6, height: 6)
                        Text("Recording (\(appState.macroStepCount) steps)")
                            .font(.system(size: 11, weight: .medium, design: .rounded))
                            .foregroundStyle(.red)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    private func macroCard(_ macro: MacroMetadata) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(macro.name)
                        .font(.system(size: 13, weight: .semibold, design: .rounded))
                        .lineLimit(1)

                    if !macro.description.isEmpty {
                        Text(macro.description)
                            .font(.system(size: 11, design: .rounded))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }

                Spacer()

                // Run button
                Button(action: { onRun(macro.id) }) {
                    Image(systemName: "play.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(.green)
                        .frame(width: 28, height: 28)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(Color.green.opacity(0.15))
                        )
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 12) {
                // App context
                if !macro.appContext.isEmpty {
                    HStack(spacing: 3) {
                        Image(systemName: "app")
                            .font(.system(size: 9))
                        Text(macro.appContext)
                            .font(.system(size: 10, design: .rounded))
                    }
                    .foregroundStyle(.secondary)
                }

                // Steps
                HStack(spacing: 3) {
                    Image(systemName: "list.number")
                        .font(.system(size: 9))
                    Text("\(macro.stepCount) steps")
                        .font(.system(size: 10, design: .rounded))
                }
                .foregroundStyle(.secondary)

                // Uses
                if macro.useCount > 0 {
                    HStack(spacing: 3) {
                        Image(systemName: "arrow.counterclockwise")
                            .font(.system(size: 9))
                        Text("\(macro.useCount)x")
                            .font(.system(size: 10, design: .rounded))
                    }
                    .foregroundStyle(.secondary)
                }

                Spacer()

                // Delete button
                Button(action: { onDelete(macro.id) }) {
                    Image(systemName: "trash")
                        .font(.system(size: 10))
                        .foregroundStyle(.red.opacity(0.7))
                }
                .buttonStyle(.plain)
            }

            // Tags
            if !macro.tags.isEmpty {
                HStack(spacing: 4) {
                    ForEach(macro.tags.prefix(4), id: \.self) { tag in
                        Text(tag)
                            .font(.system(size: 9, weight: .medium, design: .rounded))
                            .foregroundStyle(.blue.opacity(0.8))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: 4)
                                    .fill(Color.blue.opacity(0.1))
                            )
                    }
                }
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color.white.opacity(0.06))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .strokeBorder(Color.white.opacity(0.1), lineWidth: 0.5)
                )
        )
    }

}
