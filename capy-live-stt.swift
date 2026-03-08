#!/usr/bin/env swift

/**
 * Capy Live STT — Real-time speech-to-text bridge using macOS SFSpeechRecognizer.
 *
 * Outputs JSON lines to stdout as the user speaks:
 *   {"type":"interim","text":"how are"}
 *   {"type":"interim","text":"how are you"}
 *   {"type":"final","text":"how are you doing"}
 *   {"type":"silence"}
 *   {"type":"ready"}
 *   {"type":"error","message":"..."}
 *
 * Usage:
 *   swift capy-live-stt.swift [--timeout 10] [--silence 2.0]
 *
 * The process runs until:
 *   - Final transcription is received + silence timeout
 *   - Max duration is reached
 *   - SIGTERM/SIGINT is received
 *   - "stop" is written to stdin
 */

import Foundation
import Speech
import AVFoundation

// ============================================================
// CONFIG
// ============================================================
let maxDuration: TimeInterval = {
    if let idx = CommandLine.arguments.firstIndex(of: "--timeout"),
       idx + 1 < CommandLine.arguments.count,
       let val = Double(CommandLine.arguments[idx + 1]) {
        return val
    }
    return 60.0
}()

let silenceTimeout: TimeInterval = {
    if let idx = CommandLine.arguments.firstIndex(of: "--silence"),
       idx + 1 < CommandLine.arguments.count,
       let val = Double(CommandLine.arguments[idx + 1]) {
        return val
    }
    return 3.0
}()

let wakeMode = CommandLine.arguments.contains("--wake")

// ============================================================
// OUTPUT
// ============================================================
func emit(_ dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict),
          let str = String(data: data, encoding: .utf8) else { return }
    FileHandle.standardOutput.write(Data((str + "\n").utf8))
}

// ============================================================
// MAIN
// ============================================================
let speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))!
let audioEngine = AVAudioEngine()
var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
var recognitionTask: SFSpeechRecognitionTask?
var silenceTimer: Timer?
var maxTimer: Timer?
var lastTranscript = ""
var hasFinal = false

func cleanup() {
    audioEngine.stop()
    audioEngine.inputNode.removeTap(onBus: 0)
    recognitionRequest?.endAudio()
    recognitionTask?.cancel()
    silenceTimer?.invalidate()
    maxTimer?.invalidate()
}

func finish() {
    cleanup()
    exit(0)
}

// Handle SIGTERM/SIGINT gracefully
signal(SIGTERM) { _ in finish() }
signal(SIGINT) { _ in finish() }

// Check authorization
SFSpeechRecognizer.requestAuthorization { status in
    DispatchQueue.main.async {
        guard status == .authorized else {
            emit(["type": "error", "message": "Speech recognition not authorized. Grant permission in System Settings > Privacy > Speech Recognition."])
            exit(1)
        }
        startRecognition()
    }
}

func resetSilenceTimer() {
    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: silenceTimeout, repeats: false) { _ in
        emit(["type": "silence"])
        finish()
    }
}

func startRecognition() {
    guard speechRecognizer.isAvailable else {
        emit(["type": "error", "message": "Speech recognizer not available"])
        exit(1)
    }

    recognitionRequest = SFSpeechAudioBufferRecognitionRequest()
    guard let request = recognitionRequest else {
        emit(["type": "error", "message": "Could not create recognition request"])
        exit(1)
    }

    request.shouldReportPartialResults = true

    // Use on-device recognition if available (lower latency, works offline)
    if #available(macOS 13.0, *) {
        request.requiresOnDeviceRecognition = false // Allow server for better accuracy
        if speechRecognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true // Prefer on-device when available
        }
    }

    recognitionTask = speechRecognizer.recognitionTask(with: request) { result, error in
        if let result = result {
            let transcript = result.bestTranscription.formattedString

            if transcript != lastTranscript {
                lastTranscript = transcript

                if result.isFinal {
                    hasFinal = true
                    emit(["type": "final", "text": transcript])
                    // Give a moment then exit
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        finish()
                    }
                } else {
                    emit(["type": "interim", "text": transcript])
                    resetSilenceTimer()
                }
            }
        }

        if let error = error {
            let nsError = error as NSError
            // Ignore "no speech detected" (error 1110) - just means silence
            if nsError.domain == "kAFAssistantErrorDomain" && nsError.code == 1110 {
                emit(["type": "silence"])
                finish()
                return
            }
            emit(["type": "error", "message": error.localizedDescription])
            finish()
        }
    }

    // Tap the audio input
    let inputNode = audioEngine.inputNode
    let recordingFormat = inputNode.outputFormat(forBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { buffer, _ in
        recognitionRequest?.append(buffer)
    }

    do {
        audioEngine.prepare()
        try audioEngine.start()
    } catch {
        emit(["type": "error", "message": "Audio engine failed: \(error.localizedDescription)"])
        exit(1)
    }

    emit(["type": "ready"])

    // Start silence timer
    resetSilenceTimer()

    // Max duration safety
    maxTimer = Timer.scheduledTimer(withTimeInterval: maxDuration, repeats: false) { _ in
        emit(["type": "timeout"])
        finish()
    }
}

// Read stdin for stop commands (non-blocking)
DispatchQueue.global().async {
    while let line = readLine() {
        if line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "stop" {
            DispatchQueue.main.async { finish() }
            break
        }
    }
}

// Run the main loop
RunLoop.main.run()
