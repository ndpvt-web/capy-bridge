#!/usr/bin/env swift
import CoreAudio
import Foundation

// Setup audio routing for Capy Call Agent
// Routing: mic captures caller from speakers, TTS goes to BlackHole → call app input

func getAllDeviceIDs() -> [AudioDeviceID] {
    var propAddr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &propAddr, 0, nil, &dataSize)
    let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
    var devices = [AudioDeviceID](repeating: 0, count: count)
    AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &propAddr, 0, nil, &dataSize, &devices)
    return devices
}

func getDeviceName(_ deviceID: AudioDeviceID) -> String {
    var propAddr = AudioObjectPropertyAddress(
        mSelector: kAudioObjectPropertyName,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var name: CFString = "" as CFString
    var dataSize = UInt32(MemoryLayout<CFString>.size)
    AudioObjectGetPropertyData(deviceID, &propAddr, 0, nil, &dataSize, &name)
    return name as String
}

func getDeviceUID(_ deviceID: AudioDeviceID) -> String {
    var propAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceUID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var uid: CFString = "" as CFString
    var dataSize = UInt32(MemoryLayout<CFString>.size)
    AudioObjectGetPropertyData(deviceID, &propAddr, 0, nil, &dataSize, &uid)
    return uid as String
}

func setDefaultDevice(_ deviceID: AudioDeviceID, input: Bool) {
    var propAddr = AudioObjectPropertyAddress(
        mSelector: input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var id = deviceID
    let status = AudioObjectSetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &propAddr, 0, nil,
        UInt32(MemoryLayout<AudioDeviceID>.size),
        &id
    )
    if status != noErr {
        print("  Warning: Failed to set default \(input ? "input" : "output") device: OSStatus \(status)")
    }
}

// List devices
let devices = getAllDeviceIDs()
var blackholeID: AudioDeviceID = 0
var speakersID: AudioDeviceID = 0
var micID: AudioDeviceID = 0

print("=== Audio Devices ===")
for dev in devices {
    let name = getDeviceName(dev)
    let uid = getDeviceUID(dev)
    print("  \(dev): \(name) [\(uid)]")
    if name.contains("BlackHole 2ch") { blackholeID = dev }
    if name.contains("Speakers") { speakersID = dev }
    if name.contains("Microphone") && !name.contains("Aggregate") { micID = dev }
}

guard blackholeID != 0 else {
    print("\nERROR: BlackHole 2ch not found! Install it first.")
    exit(1)
}

print("\n=== Setting up for Call Agent ===")

// Set system default output to speakers (caller's voice plays through speakers)
if speakersID != 0 {
    setDefaultDevice(speakersID, input: false)
    print("Default output: MacBook Pro Speakers (caller's voice)")
}

// Set system default input to built-in mic (agent captures caller from speakers)
if micID != 0 {
    setDefaultDevice(micID, input: true)
    print("Default input: MacBook Pro Microphone (agent captures caller)")
}

print("\n=== Setup Complete ===")
print("")
print("For WhatsApp/Zoom call:")
print("  1. Set call app OUTPUT to: MacBook Pro Speakers (default)")
print("  2. Set call app INPUT to:  BlackHole 2ch")
print("     (In Zoom: Settings > Audio > Microphone > BlackHole 2ch)")
print("     (In WhatsApp: Uses system default - change via System Settings)")
print("  3. Start call-agent session via API or monitor dashboard")
print("")
print("Audio flow:")
print("  Caller speaks -> speakers -> mic -> agent captures -> STT -> LLM")
print("  Agent responds -> TTS -> BlackHole 2ch -> call app mic -> caller hears")
print("")
print("BlackHole 2ch ID: \(blackholeID) (for call app microphone input)")
