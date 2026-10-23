// Node half of the voice-input plugin.
//
// Pure UI plugin: this exists only so the package appears in the host Loader,
// which is what lets `dsh-client-modules` discover the browser bundle through the
// `dsh.client` declaration. There is no host behaviour and no server route:
// speech recognition runs entirely in the browser.
export function apply() {}
