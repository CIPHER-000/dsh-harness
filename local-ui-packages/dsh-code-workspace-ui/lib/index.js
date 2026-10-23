// Node half of the workspace UI plugin.
//
// Pure UI plugin: this exists so the package appears in the host Loader, which is
// what lets `dsh-client-modules` discover it. The browser half ships through
// `exports["./client"]`, declared by `dsh.client` in package.json. No host
// behaviour belongs here — the panel reads the workspace over the ordinary HTTP
// routes the `code-workspace` host plugin registers on the existing web server.
export function apply() {}
