import Carbon.HIToolbox
import Foundation
import os

/// ⌃⌥⌘. (Control, Option, Command, Period), whatever program is in front:
/// pauses agent access. It only ever stops; pressing it again lifts
/// nothing. A shortcut of the system's own kind, which needs no right to
/// read the keyboard.
final class StopKey {
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let onPress: () -> Void

    init(onPress: @escaping () -> Void) { self.onPress = onPress }

    /// Only while agents may use the screen: the shortcut is not taken from other programs otherwise.
    var isOn = false {
        didSet {
            guard isOn != oldValue else { return }
            isOn ? register() : unregister()
        }
    }

    private func register() {
        var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let me = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(GetApplicationEventTarget(), { _, _, me in
            guard let me else { return noErr }
            let key = Unmanaged<StopKey>.fromOpaque(me).takeUnretainedValue()
            DispatchQueue.main.async { key.onPress() }
            return noErr
        }, 1, &kind, me, &handler)
        let id = EventHotKeyID(signature: OSType(0x736F_6D6F), id: 1)  // "somo"
        let status = RegisterEventHotKey(UInt32(kVK_ANSI_Period), UInt32(cmdKey | optionKey | controlKey), id, GetApplicationEventTarget(), 0, &hotKey)
        // Another program holds it: Pause in the menu still stops agents.
        if status != noErr { Logger(subsystem: "ai.somora.mac", category: "device").error("the stop shortcut is taken (\(status, privacy: .public))") }
    }

    private func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        if let handler { RemoveEventHandler(handler) }
        hotKey = nil
        handler = nil
    }

    isolated deinit { unregister() }
}
