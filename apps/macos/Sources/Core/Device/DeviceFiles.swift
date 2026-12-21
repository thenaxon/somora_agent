import Foundation

/// Files on this Mac, for agents. Every call works with the place a path
/// really leads to and refuses the app's own folders: the keys and what
/// agents may do stand there.
nonisolated struct DeviceFiles: Sendable {
    struct Stat: Encodable, Equatable, Sendable {
        var size: Int64
        /// Seconds since 1970.
        var mtime: Int
        var mode: Int

        fileprivate init(_ s: stat) {
            size = s.st_size
            mtime = s.st_mtimespec.tv_sec
            mode = Int(s.st_mode)
        }
    }

    struct Entry: Encodable, Sendable {
        var name: String
        var size: Int64
        var mtime: Int
        var mode: Int
    }

    /// The app's folders below ~/Library all carry its identifier.
    static let own = "ai.somora.mac"

    static func isOwn(_ path: String) -> Bool {
        path.split(separator: "/").contains { $0.lowercased().hasPrefix(own) }
    }

    /// Where `path` leads, links followed; what does not exist yet is
    /// added as it stands.
    static func settle(_ path: String) throws -> String {
        guard path.hasPrefix("/"), !path.contains("\0") else { throw DeviceFailure("bad-path", "Not an absolute path: \(path)") }
        guard !isOwn(path) else { throw DeviceFailure("app-files") }
        var there = path, rest: [String] = []
        while true {
            if let real = realpath(there, nil) {
                defer { free(real) }
                let settled = rest.reversed().reduce(String(cString: real)) { ($0 == "/" ? "" : $0) + "/" + $1 }
                guard !isOwn(settled) else { throw DeviceFailure("app-files") }
                return settled
            }
            guard errno == ENOENT, there != "/" else { throw DeviceFailure.system(errno, path) }
            // A link to nowhere: writing would go where it points.
            var s = stat()
            if lstat(there, &s) == 0 { throw DeviceFailure("ENOENT", "\(there) is a link to something that does not exist") }
            let part = (there as NSString).lastPathComponent
            guard part != "..", part != "." else { throw DeviceFailure.system(ENOENT, path) }
            rest.append(part)
            there = (there as NSString).deletingLastPathComponent
        }
    }

    static func about(_ path: String) throws -> Stat {
        let real = try settle(path)
        var s = stat()
        guard stat(real, &s) == 0 else { throw DeviceFailure.system(errno, path) }
        return Stat(s)
    }

    /// Of something that exists.
    static func resolve(_ path: String) throws -> String {
        let real = try settle(path)
        var s = stat()
        guard lstat(real, &s) == 0 else { throw DeviceFailure.system(errno, path) }
        return real
    }

    /// Entries as they are: a link is one, not what it points to.
    static func list(_ path: String) throws -> [Entry] {
        let real = try settle(path)
        guard let dir = opendir(real) else { throw DeviceFailure.system(errno, path) }
        defer { closedir(dir) }
        var entries: [Entry] = []
        while let next = readdir(dir) {
            let name = withUnsafePointer(to: &next.pointee.d_name) { $0.withMemoryRebound(to: CChar.self, capacity: Int(next.pointee.d_namlen) + 1) { String(cString: $0) } }
            var s = stat()
            if name == "." || name == ".." || lstat("\(real)/\(name)", &s) != 0 { continue }
            let found = Stat(s)
            entries.append(Entry(name: name, size: found.size, mtime: found.mtime, mode: found.mode))
        }
        return entries
    }

    /// Opens a file for reading; the caller closes it.
    static func openForReading(_ path: String) throws -> Int32 {
        let real = try settle(path)
        // Without O_NONBLOCK a named pipe would wait for a writer forever.
        let fd = open(real, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw DeviceFailure.system(errno, path) }
        var s = stat()
        guard fstat(fd, &s) == 0, s.st_mode & S_IFMT == S_IFREG else {
            close(fd)
            throw s.st_mode & S_IFMT == S_IFDIR ? DeviceFailure("EISDIR", "That is a folder: \(path)") : DeviceFailure("not-a-file", "Not a regular file: \(path)")
        }
        return fd
    }

    /// The next piece; nil at the end.
    static func readPiece(_ fd: Int32) throws -> Data? {
        var data = Data(count: DeviceProtocol.piece)
        let count = data.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
        guard count >= 0 else { throw DeviceFailure.system() }
        return count == 0 ? nil : data.prefix(count)
    }

    /// `check` throws when it is no longer wanted.
    static func write(_ path: String, _ content: Data, mode: String, permissions: Int?, _ check: () throws -> Void = {}) throws {
        let real = try settle(path)
        switch mode {
        case "create":
            try put(content, into: real, flags: O_WRONLY | O_CREAT | O_EXCL, permissions: nil, shown: path, check)
        case "append":
            try put(content, into: real, flags: O_WRONLY | O_APPEND | O_CREAT, permissions: nil, shown: path, check)
        case "replace":
            var s = stat()
            let isThere = lstat(real, &s) == 0
            if isThere, s.st_mode & S_IFMT != S_IFREG { throw DeviceFailure("not-a-file", "Not a regular file: \(path)") }
            // Written beside it and then put in its place, so nobody ever
            // reads half of it.
            let new = "\(real).somora-tmp.\(UUID().uuidString.prefix(8))"
            do {
                try put(content, into: new, flags: O_WRONLY | O_CREAT | O_EXCL, permissions: permissions ?? (isThere ? Int(s.st_mode & 0o7777) : nil), shown: path)
                try check()
                guard rename(new, real) == 0 else { throw DeviceFailure.system(errno, path) }
            } catch {
                unlink(new)
                throw error
            }
        default: throw DeviceFailure("bad-mode", "Unknown way to write: \(mode)")
        }
    }

    private static func put(_ content: Data, into path: String, flags: Int32, permissions: Int?, shown: String, _ check: () throws -> Void = {}) throws {
        // With rights of its own nobody else may read it before it has them.
        let fd = open(path, flags | O_CLOEXEC | O_NONBLOCK, permissions == nil ? 0o666 : 0o600)
        guard fd >= 0 else { throw DeviceFailure.system(errno, shown) }
        defer { close(fd) }
        do { try check() } catch {
            // Only what was made here just now.
            if flags & O_EXCL != 0 { unlink(path) }
            throw error
        }
        if let permissions, fchmod(fd, mode_t(permissions & 0o7777)) != 0 { throw DeviceFailure.system(errno, shown) }
        try content.withUnsafeBytes { bytes in
            var done = 0
            while done < bytes.count {
                let count = Darwin.write(fd, bytes.baseAddress! + done, bytes.count - done)
                guard count > 0 else { throw DeviceFailure.system(errno, shown) }
                done += count
            }
        }
    }

    /// With the folders above it.
    static func makeFolder(_ path: String, _ check: () throws -> Void = {}) throws {
        let real = try settle(path)
        try check()
        do { try FileManager.default.createDirectory(atPath: real, withIntermediateDirectories: true) } catch {
            let number = ((error as NSError).userInfo[NSUnderlyingErrorKey] as? NSError)?.code ?? Int(EIO)
            throw DeviceFailure.system(Int32(number), path)
        }
    }

    /// ripgrep's arguments. Built here and not taken from the server: some
    /// of its options run programs, which "files" does not allow.
    static func searchArguments(_ request: DeviceRequest, in path: String) -> [String] {
        var out = ["--no-config", "--no-messages", "--no-require-git"]
        if let pattern = request.pattern {
            if request.filesOnly == true {
                out.append("--files-with-matches")
            } else {
                out += ["--json", "--max-count=\(max(1, request.limit ?? 50))"]
                if let lines = request.context, lines > 0 { out.append("--context=\(min(5, lines))") }
            }
            if let include = request.include { out.append("--glob=\(include)") }
            if request.caseInsensitive == true { out.append("--ignore-case") }
            out.append("--regexp=\(pattern)")
        } else {
            out.append("--files")
        }
        return out + ["--iglob=!**/\(own)*", "--", path]
    }
}
