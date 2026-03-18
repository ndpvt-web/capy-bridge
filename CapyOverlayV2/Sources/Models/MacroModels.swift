import Foundation

struct MacroMetadata: Identifiable {
    let id: String
    var name: String
    var description: String
    var tags: [String]
    var createdAt: String
    var duration: Double
    var appContext: String
    var stepCount: Int
    var useCount: Int

    init(from json: [String: Any]) {
        self.id = json["id"] as? String ?? UUID().uuidString
        self.name = json["name"] as? String ?? "Untitled"
        self.description = json["description"] as? String ?? ""
        self.tags = json["tags"] as? [String] ?? []
        self.createdAt = json["createdAt"] as? String ?? ""
        self.duration = json["duration"] as? Double ?? 0
        self.appContext = json["appContext"] as? String ?? ""
        self.stepCount = json["stepCount"] as? Int ?? 0
        self.useCount = json["useCount"] as? Int ?? 0
    }
}

struct MacroListResponse {
    let macros: [MacroMetadata]

    init(from json: [String: Any]) {
        if let arr = json["macros"] as? [[String: Any]] {
            self.macros = arr.map { MacroMetadata(from: $0) }
        } else {
            self.macros = []
        }
    }
}

struct MacroSearchResponse {
    let results: [MacroMetadata]

    init(from json: [String: Any]) {
        if let arr = json["results"] as? [[String: Any]] {
            self.results = arr.map { MacroMetadata(from: $0) }
        } else {
            self.results = []
        }
    }
}

struct MacroRecordStartResponse {
    let macroId: String

    init(from json: [String: Any]) {
        self.macroId = json["macroId"] as? String ?? ""
    }
}

struct MacroRecordStopResponse {
    let macroId: String
    let name: String
    let stepCount: Int

    init(from json: [String: Any]) {
        self.macroId = json["macroId"] as? String ?? ""
        self.name = json["name"] as? String ?? ""
        self.stepCount = json["stepCount"] as? Int ?? 0
    }
}
