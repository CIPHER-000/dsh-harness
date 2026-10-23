// Node half of the dashboard plugin.
//
// Pure UI plugin: this exists so the package appears in the host Loader, which
// is what makes `dsh-client-modules` scan it. The browser half ships through
// `exports["./client"]` and is discovered from the `dsh.client` declaration in
// package.json. There is deliberately no host behaviour here — the panel reads
// the orchestration state over the ordinary HTTP routes that the host-plane
// `agent-team` plugin registers on the existing web server, so no second server,
// no RPC codegen, and no service of its own.

/** No host-side behaviour. */
export function apply() {}
