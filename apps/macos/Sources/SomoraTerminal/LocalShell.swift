import Foundation

/// A shell on this very Mac is just that: this process becomes the
/// person's login shell, as in any new Terminal window.
enum LocalShell {
    static func run(_ title: String) -> Never {
        let shell = DeviceCommand.shell
        chdir(NSHomeDirectory())
        FileHandle.standardOutput.write(Data("\u{1b}[H\u{1b}[2J\u{1b}[3J\u{1b}]0;\(title.filter { !$0.isNewline && $0 != "\u{7}" && $0 != "\u{1b}" })\u{7}".utf8))
        var arguments: [UnsafeMutablePointer<CChar>?] = [strdup("-" + URL(filePath: shell).lastPathComponent), nil]
        execv(shell, &arguments)
        print("somora: \(shell) could not be started: \(String(cString: strerror(errno)))")
        exit(1)
    }
}
