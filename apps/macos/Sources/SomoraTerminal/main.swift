// Shows a terminal of the somora server, or one on this Mac itself, in
// the terminal it runs in.
// Started by the app, which names its socket and a ticket in the environment.

import Foundation

setvbuf(stdout, nil, _IONBF, 0)
let environment = ProcessInfo.processInfo.environment
guard let socket = environment["SOMORA_SOCKET"], let ticket = environment["SOMORA_TICKET"], let access = Handover.ask(socket: socket, ticket: ticket) else {
    print("somora: this terminal could not be opened. Open it again from the somora app.")
    exit(1)
}
unsetenv("SOMORA_SOCKET")
unsetenv("SOMORA_TICKET")
if access.isHere == true, access.tmux == nil { LocalShell.run(access.title) }
let here = LocalTerminal(access), there = here == nil ? RemoteTerminal(access) : nil
here?.run()
there?.run()
dispatchMain()
