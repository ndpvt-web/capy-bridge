import Foundation
import CoreAudio

struct AudioDeviceInfo {
    let id: AudioDeviceID
    let name: String
    let uid: String
    let hasInput: Bool
    let hasOutput: Bool
    var isBlackHole: Bool { name.lowercased().contains("blackhole") }
}

class AudioMonitor {
    weak var appState: AppState?
    private var isRunning = false

    func start() {
        isRunning = true
        scanDevices()
        installListeners()
        print("[CapyOverlay v2] Audio monitor started")
    }

    func stop() {
        isRunning = false
    }

    // MARK: - Device Scanning

    func scanDevices() {
        guard isRunning else { return }

        let devices = getAllAudioDevices()
        let defaultInputID = getDefaultDevice(input: true)
        let defaultOutputID = getDefaultDevice(input: false)

        let inputName = devices.first(where: { $0.id == defaultInputID })?.name ?? "Unknown"
        let outputName = devices.first(where: { $0.id == defaultOutputID })?.name ?? "Unknown"
        let blackHole = devices.first(where: { $0.isBlackHole })
        let blackHoleIsInput = blackHole.map { $0.id == defaultInputID } ?? false

        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isRunning else { return }
            self.appState?.hasBlackHole = blackHole != nil
            self.appState?.blackHoleIsInput = blackHoleIsInput
            self.appState?.defaultInputDevice = inputName
            self.appState?.defaultOutputDevice = outputName
            self.appState?.audioDeviceNames = devices.map { $0.name }

            if blackHole != nil {
                print("[CapyOverlay v2] BlackHole detected, isInput=\(blackHoleIsInput)")
            }
            print("[CapyOverlay v2] Audio: in=\(inputName), out=\(outputName), devices=\(devices.count)")
        }
    }

    // MARK: - CoreAudio Helpers

    private func getAllAudioDevices() -> [AudioDeviceInfo] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )

        var dataSize: UInt32 = 0
        var status = AudioObjectGetPropertyDataSize(
            AudioObjectID(kAudioObjectSystemObject),
            &address, 0, nil, &dataSize
        )
        guard status == noErr, dataSize > 0 else { return [] }

        let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
        var deviceIDs = [AudioDeviceID](repeating: 0, count: count)
        status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address, 0, nil, &dataSize, &deviceIDs
        )
        guard status == noErr else { return [] }

        return deviceIDs.compactMap { id -> AudioDeviceInfo? in
            guard let name = getDeviceName(id),
                  let uid = getDeviceUID(id) else { return nil }
            let hasInput = deviceHasStreams(id, input: true)
            let hasOutput = deviceHasStreams(id, input: false)
            return AudioDeviceInfo(id: id, name: name, uid: uid, hasInput: hasInput, hasOutput: hasOutput)
        }
    }

    private func getDeviceName(_ deviceID: AudioDeviceID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioObjectPropertyName,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var name: CFString = "" as CFString
        var size = UInt32(MemoryLayout<CFString>.size)
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &name)
        return status == noErr ? name as String : nil
    }

    private func getDeviceUID(_ deviceID: AudioDeviceID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var uid: CFString = "" as CFString
        var size = UInt32(MemoryLayout<CFString>.size)
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &uid)
        return status == noErr ? uid as String : nil
    }

    private func deviceHasStreams(_ deviceID: AudioDeviceID, input: Bool) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )

        var dataSize: UInt32 = 0
        let status = AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &dataSize)
        guard status == noErr, dataSize > 0 else { return false }

        let bufferCount = Int(dataSize)
        let rawPtr = UnsafeMutableRawPointer.allocate(byteCount: bufferCount, alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { rawPtr.deallocate() }

        let bufferListPtr = rawPtr.bindMemory(to: AudioBufferList.self, capacity: 1)
        var mutableSize = dataSize
        let getStatus = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &mutableSize, bufferListPtr)
        guard getStatus == noErr else { return false }

        let bufferList = bufferListPtr.pointee
        if bufferList.mNumberBuffers == 0 { return false }
        // Check if any buffer has channels
        return bufferList.mBuffers.mNumberChannels > 0
    }

    private func getDefaultDevice(input: Bool) -> AudioDeviceID {
        var address = AudioObjectPropertyAddress(
            mSelector: input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID: AudioDeviceID = 0
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address, 0, nil, &size, &deviceID
        )
        return deviceID
    }

    // MARK: - Change Listeners

    private func installListeners() {
        // Device list changes (plug/unplug)
        var devicesAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &devicesAddr,
            DispatchQueue.main
        ) { [weak self] _, _ in
            self?.scanDevices()
        }

        // Default input device changes
        var inputAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &inputAddr,
            DispatchQueue.main
        ) { [weak self] _, _ in
            self?.scanDevices()
        }

        // Default output device changes
        var outputAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &outputAddr,
            DispatchQueue.main
        ) { [weak self] _, _ in
            self?.scanDevices()
        }
    }
}
